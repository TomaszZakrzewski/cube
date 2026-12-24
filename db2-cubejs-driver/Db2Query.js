/**
 * @license Apache-2.0
 * @fileoverview The `Db2Query` SQL dialect, for Db2 11.1 and later on Linux, UNIX and Windows.
 */

const { parseSqlInterval } = require('@cubejs-backend/shared');
const { BaseFilter, BaseQuery, BaseSegment, UserError } = require('@cubejs-backend/schema-compiler');
const { splitSql, castAggregates } = require('./sqlText');

// TRUNC_TIMESTAMP format elements. `IW` is the ISO week, which starts on Monday.
const GRANULARITY_FORMAT = {
  second: 'SS',
  minute: 'MI',
  hour: 'HH',
  day: 'DD',
  week: 'IW',
  month: 'MM',
  quarter: 'Q',
  year: 'YYYY',
};

// Db2 has no labeled duration for weeks and quarters
const DURATIONS = {
  year: ['YEARS', 1],
  quarter: ['MONTHS', 3],
  month: ['MONTHS', 1],
  week: ['DAYS', 7],
  day: ['DAYS', 1],
  hour: ['HOURS', 1],
  minute: ['MINUTES', 1],
  second: ['SECONDS', 1],
};

const SECONDS_IN = { week: 604800, day: 86400, hour: 3600, minute: 60, second: 1 };
const MONTHS_IN = { year: 12, quarter: 3, month: 1 };

const NOW_UTC = '(CURRENT TIMESTAMP - CURRENT TIMEZONE)';
const ESCAPE = 'ESCAPE \'\\\'';
const PATTERN_TYPE = 'VARCHAR(4000)';

// `CAST(... AS TIMESTAMP)` accepts neither the `T` nor the `Z` of the ISO 8601 values Cube binds.
// Timestamps have neither when they are cast to a string, so a column passes through unchanged.
const toTimestamp = (value) => `CAST(REPLACE(REPLACE(CAST(${value} AS VARCHAR(64)), 'T', ' '), 'Z', '') AS TIMESTAMP)`;

// Db2 converts a bare `?` to the type of the column, which cuts 1.5 to 1 next to an INTEGER
const NUMBER_CAST = 'CAST(? AS DECFLOAT(34))';
const NUMBER_CAST_OR_MARKER = /CAST\((\?|\$(\d+)\$) AS DECFLOAT\(34\)\)|\?/g;
const MAX_DECIMAL_DIGITS = 31;

/**
 * The type that keeps all digits of a number. It is a decimal when possible: 0.1 in a DOUBLE column
 * is equal to a decimal 0.1, but not to a DECFLOAT one.
 */
const numberType = (value) => {
  const [, digits, fraction = '', exponent] = `${value}`.trim().match(/^[+-]?0*(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i) || [];
  const scale = Math.max(0, fraction.length - Number(exponent || 0));
  const integerDigits = Math.max(0, (digits || '').length + Number(exponent || 0));
  if (digits !== undefined && integerDigits + scale <= MAX_DECIMAL_DIGITS) {
    return `DECIMAL(${MAX_DECIMAL_DIGITS},${scale})`;
  }
  // JavaScript writes very small and large floating-point numbers with an exponent
  return exponent ? 'DOUBLE' : 'DECFLOAT(34)';
};

const isNumeric = (value) => `${value}`.trim() !== '' && Number.isFinite(Number(value));

/**
 * Replaces the casts of the native planner, whose template does not know the value
 */
const castNumbers = (sql, params) => {
  let idx = 0;
  return splitSql(sql).map(({ text, isCode }) => (!isCode ? text : text.replace(NUMBER_CAST_OR_MARKER, (match, marker, position) => {
    const value = params[position === undefined ? idx : position];
    if (position === undefined) {
      idx += 1;
    }
    return marker ? `CAST(${marker} AS ${numberType(value)})` : match;
  }))).join('');
};

const sumOf = (parsedInterval, units) => Object.entries(units)
  .reduce((sum, [unit, size]) => sum + (parsedInterval[unit] || 0) * size, 0);

// Renders `{% if date_part == ... %}` branches
const byDatePart = (branches, fallback = '') => `${Object.entries(branches)
  .map(([part, sql], i) => `{% ${i ? 'elif' : 'if'} date_part|lower == '${part}' %}${sql}`)
  .join('')}${fallback && `{% else %}${fallback}`}{% endif %}`;

class Db2Filter extends BaseFilter {
  castParameter() {
    if (!this.measure && this.definition().type === 'time' && this.dateFieldType() !== 'string') {
      return this.query.timeStampCast('?');
    }
    return '?';
  }

  allocateCastParam(param) {
    const { type } = this.definition();
    const isNumber = this.measure ? !['string', 'time', 'boolean'].includes(type) : type === 'number';
    return isNumber && isNumeric(param)
      ? this.query.paramAllocator.allocateParamsForQuestionString(`CAST(? AS ${numberType(param)})`, [param])
      : super.allocateCastParam(param);
  }

  /**
   * "ILIKE" is not supported
   */
  likeIgnoreCase(column, not, param, type) {
    const p = (!type || type === 'contains' || type === 'ends') ? '\'%\' || ' : '';
    const s = (!type || type === 'contains' || type === 'starts') ? ' || \'%\'' : '';
    // CHAR columns are padded with spaces, so spaces at the end count on neither side
    const trim = (text) => (type === 'ends' ? `RTRIM(${text})` : text);
    const value = `LOWER(${trim(`CAST(${this.allocateParam(param)} AS ${PATTERN_TYPE})`)})`;
    return `LOWER(${trim(column)})${not ? ' NOT' : ''} LIKE ${p}${value}${s} ${ESCAPE}`;
  }
}

class Db2Segment extends BaseSegment {
  filterToWhere() {
    const where = super.filterToWhere();
    // A rollup stores the segment as a column
    return this.query.safeEvaluateSymbolContext().rollupQuery ? `${where} = TRUE` : where;
  }
}

class Db2Query extends BaseQuery {
  newFilter(filter) {
    return new Db2Filter(this, filter);
  }

  newSegment(segment) {
    return new Db2Segment(this, segment);
  }

  /**
   * SQL of the legacy planner
   */
  buildParamAnnotatedSql() {
    return castAggregates(super.buildParamAnnotatedSql());
  }

  /**
   * The native planner writes `avg()` and `sum()` itself, so they can only be changed afterwards
   */
  buildSqlAndParamsRust(exportAnnotatedSql) {
    const [sql, params] = super.buildSqlAndParamsRust(exportAnnotatedSql);
    // Runs in Cube Store
    if (this.externalPreAggregationQuery()) {
      return [sql, params];
    }
    return [castAggregates(castNumbers(sql, params)), params];
  }

  /**
   * Db2 timestamps have microseconds, so a range that ends at .999 would miss the last ones
   */
  timestampFormat() {
    return 'YYYY-MM-DD[T]HH:mm:ss.SSSSSS[Z]';
  }

  timestampPrecision() {
    return 6;
  }

  limitOffsetClause(limit, offset) {
    const offsetClause = offset != null ? ` OFFSET ${offset} ROWS` : '';
    const limitClause = limit != null ? ` FETCH FIRST ${limit} ROWS ONLY` : '';
    return `${offsetClause}${limitClause}`;
  }

  /**
   * Db2 reads a number in GROUP BY as a constant, not as the position of a column
   */
  groupByClause() {
    // Time dimensions without granularity return null from selectColumns()
    const names = this.dimensionsForSelect()
      .filter((d) => d.selectColumns())
      .flatMap((d) => d.dimensionSql());
    return this.rollupGroupByClause(names);
  }

  aggregateSubQueryGroupByClause() {
    const columns = this.dimensionColumns(this.escapeColumnName('keys'));
    return columns.length ? ` GROUP BY ${columns.join(', ')}` : '';
  }

  overTimeSeriesSelect(cumulativeMeasures, dateSeriesSql, baseQuery, dateJoinConditionSql, baseQueryAlias) {
    const groupBy = [
      ...this.timeDimensions.map((d) => `${d.dateSeriesAliasName()}.${this.escapeColumnName('date_from')}`),
      ...this.dimensions.filter((d) => d.selectColumns()).map((d) => d.aliasName()),
    ];
    return `SELECT ${this.overTimeSeriesForSelect(cumulativeMeasures)} FROM ${dateSeriesSql}` +
      ` LEFT JOIN (${baseQuery}) AS ${baseQueryAlias} ON ${dateJoinConditionSql}` +
      ` GROUP BY ${groupBy.join(', ')}`;
  }

  convertTz(field) {
    if (!this.timezone || this.timezone === 'UTC') {
      return `CAST(${field} AS TIMESTAMP)`;
    }
    return `FROM_UTC_TIMESTAMP(CAST(${field} AS TIMESTAMP), '${this.timezone}')`;
  }

  timeStampCast(value) {
    return toTimestamp(value);
  }

  dateTimeCast(value) {
    return toTimestamp(value);
  }

  timeGroupedColumn(granularity, dimension) {
    return granularity ? `TRUNC_TIMESTAMP(${dimension}, '${GRANULARITY_FORMAT[granularity]}')` : dimension;
  }

  applyInterval(date, interval, sign) {
    const durations = Object.entries(parseSqlInterval(interval)).map(([unit, value]) => {
      if (!DURATIONS[unit]) {
        throw new UserError(`Unsupported interval unit for Db2: ${unit}`);
      }
      const [label, size] = DURATIONS[unit];
      const amount = value * size * sign;
      return ` ${amount < 0 ? '-' : '+'} ${Math.abs(amount)} ${label}`;
    });
    return `(${date}${durations.join('')})`;
  }

  addInterval(date, interval) {
    return this.applyInterval(date, interval, 1);
  }

  subtractInterval(date, interval) {
    return this.applyInterval(date, interval, -1);
  }

  dateBin(interval, source, origin) {
    const parsed = parseSqlInterval(interval);
    const months = sumOf(parsed, MONTHS_IN);
    const seconds = sumOf(parsed, SECONDS_IN);

    if (months > 0 && seconds === 0) {
      // MONTHS_BETWEEN ignores the time when both days of the month are equal, so the time of the
      // origin is taken off the source first and the months are counted between midnights
      const [date, time = '00:00:00'] = origin.split('T');
      const [h, m, s] = time.split(':').map((part) => parseInt(part, 10));
      const timeOfDay = h * 3600 + m * 60 + s;
      const shifted = timeOfDay ? `(${source} - ${timeOfDay} SECONDS)` : source;
      const count = `FLOOR(MONTHS_BETWEEN(TRUNC_TIMESTAMP(${shifted}, 'DD'), ${toTimestamp(`'${date} 00:00:00'`)}) / ${months})`;
      return `(${toTimestamp(`'${origin}'`)} + (CAST(${count} AS INTEGER) * ${months}) MONTHS)`;
    }

    if (seconds > 0 && months === 0) {
      const originTs = toTimestamp(`'${origin}'`);
      // TIMESTAMPDIFF is only an estimate, so seconds are counted from whole days
      const diff = `(CAST(DAYS(${source}) - DAYS(${originTs}) AS BIGINT) * 86400` +
        ` + MIDNIGHT_SECONDS(${source}) - MIDNIGHT_SECONDS(${originTs}))`;
      // Division of integers truncates toward zero, which is wrong before the origin
      return `(${originTs} + (CAST(FLOOR(CAST(${diff} AS DOUBLE) / ${seconds}) AS BIGINT) * ${seconds}) SECONDS)`;
    }

    throw new UserError(`Mixed month/second intervals are not supported for Db2 custom granularities: ${interval}`);
  }

  castToString(sql) {
    return `CAST(${sql} AS VARCHAR(255))`;
  }

  urlEncode(sql) {
    return [['%', '%25'], ['&', '%26'], ['=', '%3D'], ['+', '%2B'], [' ', '%20']]
      .reduce((res, [from, to]) => `REPLACE(${res}, '${from}', '${to}')`, `CAST(${sql} AS ${PATTERN_TYPE})`);
  }

  nowTimestampSql() {
    return NOW_UTC;
  }

  unixTimestampSql() {
    return `(CAST(DAYS(${NOW_UTC}) - DAYS('1970-01-01') AS BIGINT) * 86400 + MIDNIGHT_SECONDS(${NOW_UTC}))`;
  }

  /**
   * FROM is mandatory in Db2. With an external database, usually Cube Store, the key is rendered
   * and run there instead.
   */
  refreshKeySelect(sql) {
    const select = super.refreshKeySelect(sql);
    return this.externalQueryClass ? select : `${select} FROM SYSIBM.SYSDUMMY1`;
  }

  wrapSegmentForDimensionSelect(sql) {
    return `CASE WHEN ${sql} THEN TRUE ELSE FALSE END`;
  }

  preAggregationLoadSql(cube, preAggregation, tableName) {
    const [sql, params] = this.preAggregationSql(cube, preAggregation);
    return [`CREATE TABLE ${tableName} AS (${sql}) WITH DATA`, params];
  }

  preAggregationPreviewSql(tableName) {
    return this.paramAllocator.buildSqlAndParams(`SELECT * FROM ${tableName} FETCH FIRST 1000 ROWS ONLY`);
  }

  sqlTemplates() {
    const templates = super.sqlTemplates();
    const { functions, expressions, statements, tesseract, filters, types } = templates;

    functions.AVG = 'AVG(CAST({{ args_concat }} AS DECFLOAT(34)))';
    functions.SUM = 'SUM(({{ args_concat }}) + BIGINT(0))';
    functions.STRING_AGG = 'LISTAGG({% if distinct %}DISTINCT {% endif %}{{ args_concat }})';
    // CONCAT takes exactly two arguments
    functions.CONCAT = '({{ args | join(\' || \') }})';
    // LOG is the natural logarithm in Db2, and base 10 in PostgreSQL
    functions.LOG = '{% if args | length > 1 %}(LN({{ args[1] }}) / LN({{ args[0] }})){% else %}LOG10({{ args_concat }}){% endif %}';
    functions.PI = 'ACOS(-1)';
    functions.ROUND = 'ROUND({{ args_concat }}{% if args | length < 2 %}, 0{% endif %})';
    // Without a unit these count bytes
    functions.SUBSTR = 'SUBSTRING({{ args_concat }}, CODEUNITS32)';
    functions.CHARACTERLENGTH = 'CHARACTER_LENGTH({{ args[0] }}, CODEUNITS32)';
    functions.STRPOS = 'LOCATE({{ args[1] }}, {{ args[0] }}, CODEUNITS32)';
    functions.CURRENTDATE = 'CURRENT DATE';
    functions.NOW = NOW_UTC;
    functions.UTCTIMESTAMP = NOW_UTC;
    functions.DATETRUNC = `TRUNC_TIMESTAMP({{ args[1] }}, '${byDatePart(GRANULARITY_FORMAT)}')`;
    // DATEADD is being rewritten to DATE_ADD
    functions.DATE_ADD = `({{ args[0] }} + ${byDatePart({
      ...Object.fromEntries(
        Object.entries(DURATIONS).map(([unit, [label, size]]) => [unit, `(({{ interval }}) * ${size}) ${label}`])
      ),
      millisecond: '(({{ interval }}) * 1000) MICROSECONDS',
    }, '({{ interval }}) {{ date_part }}')})`;
    delete functions.DATEDIFF;

    expressions.extract = byDatePart({
      dow: '(DAYOFWEEK({{ expr }}) - 1)',
      doy: 'DAYOFYEAR({{ expr }})',
      week: 'WEEK_ISO({{ expr }})',
      quarter: 'QUARTER({{ expr }})',
    }, 'EXTRACT({{ date_part }} FROM {{ expr }})');
    expressions.timestamp_literal = toTimestamp('\'{{ value }}\'');
    expressions.like = `{{ expr }} {% if negated %}NOT {% endif %}LIKE {{ pattern }}{% if default_escape %} ${ESCAPE}{% endif %}`;
    delete expressions.ilike;
    expressions.wrap_segment_select = 'CASE WHEN {{ expr }} THEN TRUE ELSE FALSE END';
    expressions.wrap_segment_filter = '{{ expr }} = TRUE';

    // Db2 reads a number in GROUP BY as a constant
    statements.group_by_exprs = '{{ group_by | map(attribute=\'expr\') | join(\', \') }}';
    const selectWithoutLimit = statements.select
      // Recursion needs no keyword in Db2
      .replace('{% if recursive %}RECURSIVE {% endif %}', '')
      .replace(/\{% if limit is not none %\}[\s\S]*$/, '');
    statements.select = `${selectWithoutLimit}{% if offset is not none %}\nOFFSET {{ offset }} ROWS{% endif %}` +
      '{% if limit is not none %}\nFETCH FIRST {{ limit }} ROWS ONLY{% endif %}';
    statements.union = statements.union.replace('LIMIT {{ limit }}', 'FETCH FIRST {{ limit }} ROWS ONLY');
    statements.time_series_select = `SELECT ${toTimestamp('date_from')} AS "date_from",\n` +
      `${toTimestamp('date_to')} AS "date_to"\n` +
      'FROM (VALUES ' +
      '{% for time_item in seria %}' +
      '(\'{{ time_item[0] }}\', \'{{ time_item[1] }}\')' +
      '{% if not loop.last %}, {% endif %}' +
      '{% endfor %}' +
      ') AS dates (date_from, date_to)';
    statements.calc_groups_join = statements.calc_groups_join
      .replace('SELECT {{ value }} as {{ group.name }}', 'SELECT {{ value }} as {{ group.name }} FROM SYSIBM.SYSDUMMY1');

    // The type of a marker next to `||` is at most VARCHAR(254), so longer values need the cast
    // The value is text here, also when the column is a number
    const [castStart, castEnd] = NUMBER_CAST.split('?');
    const value = `{{ value | replace('${castStart}', '') | replace('${castEnd}', '') }}`;
    filters.like_pattern = `{% if start_wild %}'%' || {% endif %}CAST(${value} AS ${PATTERN_TYPE}){% if end_wild %} || '%'{% endif %}`;
    tesseract.number_param_cast = NUMBER_CAST.replace('?', '{{ expr }}');
    // CHAR columns are padded with spaces, which matters when the pattern has no `%` at the end.
    // Spaces at the end count on neither side then.
    const trim = (text) => `{% if pattern is endingwith("'%'") %}${text}{% else %}RTRIM(${text}){% endif %}`;
    tesseract.ilike = `LOWER(${trim('{{ expr }}')}) {% if negated %}NOT {% endif %}LIKE LOWER(${trim('{{ pattern }}')}) ${ESCAPE}`;
    tesseract.time_param_cast = toTimestamp('{{ expr }}');

    types.string = PATTERN_TYPE;
    types.tinyint = 'SMALLINT';
    types.float = 'REAL';
    // Db2 decimals have at most 31 digits
    types.decimal = 'DECIMAL({% if precision > 31 %}31{% else %}{{ precision }}{% endif %},{{ scale }})';
    types.binary = 'VARBINARY(4000)';
    delete types.interval;

    return templates;
  }
}

module.exports = Db2Query;
