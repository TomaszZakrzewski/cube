jest.mock('ibm_db', () => ({}));

const { prepareCompiler, CubeStoreQuery } = require('@cubejs-backend/schema-compiler');
const Db2Query = require('../Db2Query');

const model = `
cube('orders', {
  sql: 'SELECT * FROM app.orders',
  measures: {
    count: { type: 'count' },
    total: { type: 'sum', sql: 'amount' },
    average: { type: 'avg', sql: 'amount' },
    ratio: { type: 'number', sql: \`\${total} / \${count}\` },
    lastStatus: { type: 'string', sql: 'MAX(status)' },
    rolling: { type: 'sum', sql: 'amount', rollingWindow: { trailing: '2 week' } },
  },
  dimensions: {
    id: { type: 'number', sql: 'id', primaryKey: true },
    status: { type: 'string', sql: 'status' },
    createdAt: {
      type: 'time',
      sql: 'created_at',
      granularities: {
        half: { interval: '6 months', origin: '2024-01-01' },
        shift: { interval: '8 hours', origin: '2024-01-01 06:00:00' },
      },
    },
  },
  segments: { paid: { sql: "status = 'paid'" } },
  preAggregations: {
    main: { measures: [CUBE.total], dimensions: [CUBE.status], external: true },
  },
});
`;

// Constructs of the base (PostgreSQL) dialect that are invalid in Db2
const FOREIGN = /::|\bLIMIT\b|\bILIKE\b|\binterval '|GROUP BY 1|\bRECURSIVE\b|\bNOW\(\)|DATE_TRUNC\(/i;

describe.each([['native', true], ['legacy', false]])('Db2Query with the %s planner', (_, useNativeSqlPlanner) => {
  let compilers;

  beforeAll(async () => {
    process.env.CUBEJS_TESSERACT_SQL_PLANNER = `${useNativeSqlPlanner}`;
    compilers = prepareCompiler({
      localPath: () => __dirname,
      dataSchemaFiles: async () => [{ fileName: 'orders.js', content: model }],
    }, { adapter: 'postgres' });
    await compilers.compiler.compile();
  });

  const build = (options) => {
    const query = new Db2Query(compilers, { timezone: 'UTC', useNativeSqlPlanner, ...options });
    const [sql, params] = query.buildSqlAndParams();
    expect(sql).not.toMatch(FOREIGN);
    expect((sql.match(/\?/g) || []).length).toBe(params.length);
    return { query, sql, params };
  };

  const time = (granularity) => [{
    dimension: 'orders.createdAt', granularity, dateRange: ['2024-01-01', '2024-03-31'],
  }];

  it('groups by expressions, and limits', () => {
    const { sql } = build({ measures: ['orders.count'], dimensions: ['orders.status'], rowLimit: 10, offset: 5 });
    expect(sql).toMatch(/GROUP BY "?orders"?\.status/);
    expect(sql).toMatch(/OFFSET 5 ROWS\s+FETCH FIRST 10 ROWS ONLY/);
  });

  it('truncates and converts time dimensions', () => {
    const { sql } = build({ measures: ['orders.count'], timeDimensions: time('week'), timezone: 'America/New_York' });
    expect(sql).toMatch(/TRUNC_TIMESTAMP\(FROM_UTC_TIMESTAMP\(CAST\("?orders"?\.created_at AS TIMESTAMP\), 'America\/New_York'\), 'IW'\)/);
    expect(sql).toMatch(/AS VARCHAR\(64\)\), 'T', ' '\), 'Z', ''\) AS TIMESTAMP\)/);
  });

  it('filters without case and escapes wildcards', () => {
    const { sql, params } = build({
      measures: ['orders.count'],
      filters: [{ member: 'orders.status', operator: 'contains', values: ['50%'] }],
    });
    expect(sql).toMatch(/LOWER\(.*status\) LIKE .*LOWER\(.*ESCAPE '\\'/);
    expect(params).toEqual(['50\\%']);
  });

  it.each(['half', 'shift'])('bins by the custom granularity %s', (granularity) => {
    const { sql } = build({ measures: ['orders.count'], timeDimensions: time(granularity) });
    expect(sql).toMatch(granularity === 'half' ? /MONTHS_BETWEEN/ : /MIDNIGHT_SECONDS/);
  });

  it('builds a rolling window', () => {
    const { sql } = build({ measures: ['orders.rolling'], dimensions: ['orders.status'], timeDimensions: time('month') });
    expect(sql).toMatch(/FROM \(VALUES \('2024-01-01T00:00:00.000000'/);
    expect(sql).toMatch(/- 14 DAYS/);
  });

  it('averages and sums without losing decimals or overflowing', () => {
    const { sql } = build({ measures: ['orders.average', 'orders.total'] });
    expect(sql).toMatch(/CAST\(avg\(CAST\("?orders"?\.amount AS DECFLOAT\(34\)\)\) AS DOUBLE\)/);
    expect(sql).toMatch(/sum\(\("?orders"?\.amount\) \+ BIGINT\(0\)\)/);
  });

  it.each([
    ['1.5', 'DECIMAL(31,1)'],
    ['-100.254', 'DECIMAL(31,3)'],
    ['7', 'DECIMAL(31,0)'],
    // More digits than a decimal has
    ['12345678901234567890123456789012', 'DECFLOAT(34)'],
    ['1e3', 'DECIMAL(31,0)'],
    ['1.5e-7', 'DECIMAL(31,8)'],
    ['1.5e-200', 'DOUBLE'],
  ])('compares numbers with all digits of the value %s', (value, type) => {
    const cast = `CAST(? AS ${type})`;
    const filters = [
      { member: 'orders.id', operator: 'lt', values: [value] },
      { member: 'orders.id', operator: 'equals', values: [value, '3.25'] },
    ];
    const { sql, params } = build({ measures: ['orders.count'], filters });
    expect(sql).toContain(` < ${cast}`);
    expect(sql).toContain(` IN (${cast}, CAST(? AS DECIMAL(31,2)))`);
    expect(params).toEqual([value, value, '3.25']);
  });

  it('compares measures with all digits of the value', () => {
    const { sql } = build({
      measures: ['orders.count'],
      dimensions: ['orders.status'],
      filters: ['orders.average', 'orders.total', 'orders.ratio', 'orders.count']
        .map((member) => ({ member, operator: 'gte', values: ['1.5'] })),
    });
    expect(sql.match(/>= CAST\(\? AS DECIMAL\(31,1\)\)/g)).toHaveLength(4);
  });

  it('leaves values of other types alone', () => {
    const { sql } = build({
      measures: ['orders.count'],
      filters: [
        { member: 'orders.status', operator: 'equals', values: ['15'] },
        { member: 'orders.lastStatus', operator: 'equals', values: ['15'] },
        { member: 'orders.id', operator: 'contains', values: ['5'] },
      ],
    });
    expect(sql).not.toMatch(/DECIMAL|DECFLOAT/);
  });

  it('casts numbers when the parameters are annotated', () => {
    const query = new Db2Query(compilers, {
      timezone: 'UTC',
      useNativeSqlPlanner,
      measures: ['orders.count'],
      filters: [{ member: 'orders.id', operator: 'lt', values: ['1.5'] }],
    });
    expect(query.buildSqlAndParams(true)[0]).toContain('CAST($0$ AS DECIMAL(31,1))');
  });

  it('ignores the padding of CHAR columns at the end of a value', () => {
    const filter = (operator) => build({
      measures: ['orders.count'], filters: [{ member: 'orders.status', operator, values: ['RT'] }],
    }).sql;
    expect(filter('endsWith')).toMatch(/LOWER\(RTRIM\("?orders"?\.status\)\) LIKE/);
    expect(filter('notEndsWith')).toMatch(/LOWER\(RTRIM\("?orders"?\.status\)\) NOT LIKE/);
    expect(filter('contains')).not.toContain('RTRIM');
    expect(filter('startsWith')).not.toContain('RTRIM');
  });

  it('ends ranges at the last microsecond', () => {
    const { params } = build({
      measures: ['orders.count'],
      timeDimensions: [{ dimension: 'orders.createdAt', dateRange: ['2024-01-01', '2024-03-31'] }],
      filters: [{ member: 'orders.createdAt', operator: 'afterDate', values: ['2024-01-05'] }],
    });
    expect(params).toEqual(expect.arrayContaining(['2024-01-01T00:00:00.000000Z', '2024-03-31T23:59:59.999999Z']));
    params.forEach((param) => expect(param).toMatch(/\.(000000|999999)Z$/));
  });

  it('leaves SQL that runs in Cube Store alone', () => {
    const query = new Db2Query(compilers, {
      measures: ['orders.total'],
      dimensions: ['orders.status'],
      timezone: 'UTC',
      useNativeSqlPlanner,
      externalQueryClass: CubeStoreQuery,
    });
    const [sql] = query.buildSqlAndParams();
    expect(sql).toContain('orders_main');
    expect(sql).not.toMatch(/BIGINT|DECFLOAT/);
    const [description] = query.preAggregations.preAggregationsDescription();
    expect(description.loadSql[0]).toMatch(/sum\(\(.*\) \+ BIGINT\(0\)\)/);
  });

  it('applies segments', () => {
    expect(build({ measures: ['orders.total'], segments: ['orders.paid'] }).sql).toMatch(/status = 'paid'/);
  });

  it('selects refresh keys from a table', () => {
    const { query } = build({ measures: ['orders.count'] });
    query.cacheKeyQueries().forEach(([sql]) => {
      expect(sql).toMatch(/FROM SYSIBM\.SYSDUMMY1$/);
      expect(sql).not.toMatch(FOREIGN);
    });
  });
});

it('leaves refresh keys that run in Cube Store without a Db2 table', async () => {
  const compilers = prepareCompiler({
    localPath: () => __dirname,
    dataSchemaFiles: async () => [{ fileName: 'orders.js', content: model }],
  }, { adapter: 'postgres' });
  await compilers.compiler.compile();
  const query = new Db2Query(compilers, { measures: ['orders.count'], timezone: 'UTC', externalQueryClass: CubeStoreQuery });
  const [[sql, , options]] = query.cacheKeyQueries();
  expect(options.external).toBe(true);
  expect(sql).not.toContain('SYSDUMMY1');
});

describe('Db2Query intervals', () => {
  const query = Object.create(Db2Query.prototype);

  it('maps weeks and quarters to supported durations', () => {
    expect(query.addInterval('d', '1 quarter 2 week')).toBe('(d + 3 MONTHS + 14 DAYS)');
    expect(query.subtractInterval('d', '1 year')).toBe('(d - 1 YEARS)');
    expect(query.addInterval('d', '-1 day')).toBe('(d - 1 DAYS)');
  });

  it('rejects granularities that mix months and days', () => {
    expect(() => query.dateBin('1 month 1 day', 'd', '2024-01-01T00:00:00.000')).toThrow(/Mixed/);
  });
});
