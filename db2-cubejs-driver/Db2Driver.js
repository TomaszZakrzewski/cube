/**
 * @license Apache-2.0
 * @fileoverview The `Db2Driver` and related types declaration.
 */

const { getEnv, assertDataSource, Pool, keyByDataSource } = require('@cubejs-backend/shared');
const { BaseDriver, createPoolName } = require('@cubejs-backend/base-driver');
const ibmdb = require('ibm_db');
const Db2Query = require('./Db2Query');
const { splitSql } = require('./sqlText');

const Db2TypeToGenericType = {
  char: 'text',
  character: 'text',
  varchar: 'text',
  'long varchar': 'text',
  clob: 'text',
  graphic: 'text',
  vargraphic: 'text',
  'long vargraphic': 'text',
  dbclob: 'text',
  xml: 'text',
  smallint: 'int',
  integer: 'int',
  bigint: 'bigint',
  decimal: 'decimal',
  numeric: 'decimal',
  decfloat: 'decimal',
  real: 'float',
  float: 'double',
  double: 'double',
  date: 'date',
  time: 'text',
  timestamp: 'timestamp',
  boolean: 'boolean',
};

// Db2 limits a character string constant to 32672 bytes
const MAX_LITERAL_BYTES = 32672;

const isInlinable = (value) => (
  typeof value === 'string' && Buffer.byteLength(value) <= MAX_LITERAL_BYTES && !value.includes('\0')
) || (typeof value === 'number' && Number.isFinite(value));

// The CLI driver does not know nested comments, so it would count the `?` in them as markers
const hideMarkers = (text) => (text.startsWith('/*') && text.includes('/*', 2) ? text.replace(/\?/g, ' ') : text);

const toLiteral = (value) => (typeof value === 'number' ? `${value}` : `'${value.replace(/'/g, '\'\'')}'`);

// Rows fetched between two checks of the time limit
const FETCH_BATCH = 100;

const returnsRows = (sql) => /^[\s(]*(?:SELECT|WITH|VALUES)\b/i.test(
  splitSql(sql).filter(({ isCode }) => isCode).map(({ text }) => text).join(' ')
);

const NON_SYSTEM_SCHEMAS = 'columns.tabschema NOT LIKE \'SYS%\'';

class Db2Driver extends BaseDriver {
  static getDefaultConcurrency() {
    return 2;
  }

  static dialectClass() {
    return Db2Query;
  }

  constructor(config = {}) {
    super({
      testConnectionTimeout: config.testConnectionTimeout,
    });

    const dataSource = config.dataSource || assertDataSource('default');
    const preAggregations = config.preAggregations || false;

    const { maxPoolSize, pool, ...connectionConfig } = config;

    this.config = {
      user: getEnv('dbUser', { dataSource, preAggregations }),
      password: getEnv('dbPass', { dataSource, preAggregations }),
      database: getEnv('dbName', { dataSource, preAggregations }),
      host: getEnv('dbHost', { dataSource, preAggregations }),
      port: getEnv('dbPort', { dataSource, preAggregations }) || 50000,
      ssl: getEnv('dbSsl', { dataSource, preAggregations }),
      sslCa: process.env[keyByDataSource('CUBEJS_DB_SSL_CA', dataSource)],
      // In seconds
      queryTimeout: getEnv('dbQueryTimeout', { dataSource, preAggregations }),
      ...connectionConfig,
    };
    this.connectionString = Db2Driver.withQueryTimeout(
      this.config.connectionString || Db2Driver.buildConnectionString(this.config),
      this.config.queryTimeout
    );

    const acquireTimeoutMillis = pool?.acquireTimeoutMillis || 20000;
    this.connectRetryDelay = Math.min(5000, acquireTimeoutMillis / 4);

    this.pool = new Pool(createPoolName('db2', dataSource, preAggregations), {
      create: () => this.connect(),
      validate: async (connection) => {
        try {
          await this.runStatement(connection, 'SELECT 1 FROM SYSIBM.SYSDUMMY1', []);
        } catch (e) {
          this.databasePoolError(e);
          return false;
        }

        return true;
      },
      destroy: (connection) => connection.close(),
    }, {
      min: 0,
      max: maxPoolSize || getEnv('dbMaxPoolSize', { dataSource, preAggregations }) || 8,
      evictionRunIntervalMillis: 10000,
      softIdleTimeoutMillis: 30000,
      idleTimeoutMillis: 30000,
      testOnBorrow: true,
      acquireTimeoutMillis,
      ...pool,
    });
  }

  static buildConnectionString({ database, host, port, user, password, ssl, sslCa }) {
    const options = {
      DATABASE: database,
      HOSTNAME: host,
      PORT: port,
      PROTOCOL: 'TCPIP',
      UID: user,
      PWD: password,
    };

    if (ssl) {
      options.Security = 'SSL';
      if (sslCa) {
        // CLI reads the certificate itself, so it needs a path rather than the content
        if (sslCa.includes('-----BEGIN')) {
          throw new Error('Db2 requires CUBEJS_DB_SSL_CA to be a path to a certificate file, not its content.');
        }
        options.SSLServerCertificate = sslCa;
      }
    }

    return Object.entries(options)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => {
        // `;` separates keywords, so an unescaped one would let a value add keywords of its own
        if (`${value}`.includes(';')) {
          throw new Error(`Db2 connection option ${key} can not contain a semicolon.`);
        }
        return `${key}=${value};`;
      })
      .join('');
  }

  /**
   * Makes Db2 stop a statement when Cube gives up waiting for it. It limits every call to Db2, so
   * the time to fetch all rows is limited separately.
   */
  static withQueryTimeout(connectionString, seconds) {
    if (!(seconds > 0) || /(?:^|;)\s*QueryTimeout\s*=/i.test(connectionString)) {
      return connectionString;
    }
    return `${connectionString.replace(/;?\s*$/, ';')}QueryTimeout=${Math.ceil(seconds)};`;
  }

  /**
   * Db2 has only positional markers, and never treats two of them as equal. An expression with a
   * parameter that is in both SELECT and GROUP BY is therefore rejected (SQL0119N). Values bound
   * more than once are rendered as constants, which keeps such expressions identical.
   *
   * A row limit is rendered as a constant too.
   */
  static normalizeParams(query, queryValues) {
    const values = queryValues || [];
    const counts = new Map();
    values.forEach((value) => counts.set(value, (counts.get(value) || 0) + 1));

    const params = [];
    let idx = 0;

    // A `?` in a string, a name or a comment is not a parameter marker
    const sql = splitSql(query).map(({ text, isCode }) => (!isCode ? hideMarkers(text) : text.replace(/\?/g, (_, offset) => {
      const value = values[idx];
      idx += 1;

      if (/\bFETCH FIRST\s+$/i.test(text.slice(Math.max(0, offset - 32), offset))) {
        const limit = Number(value);
        if (!Number.isSafeInteger(limit) || limit < 0) {
          throw new Error(`Invalid row limit: ${value}`);
        }
        return `${limit}`;
      }

      if (counts.get(value) > 1 && isInlinable(value)) {
        return toLiteral(value);
      }

      params.push(value);
      return '?';
    }))).join('');

    if (idx !== values.length) {
      throw new Error(`The query has ${idx} parameter markers, but ${values.length} value(s) were given.`);
    }

    return { sql, params };
  }

  /**
   * The pool retries at once when this fails, until the acquire timeout. The delay keeps a wrong
   * password from being tried often enough to lock the account.
   * @protected
   */
  async connect() {
    try {
      const connection = await ibmdb.open(this.connectionString);
      this.connectError = null;
      return connection;
    } catch (e) {
      this.connectError = e;
      this.databasePoolError(e);
      await new Promise((resolve) => {
        setTimeout(resolve, this.connectRetryDelay);
      });
      throw e;
    }
  }

  /**
   * The pool reports only a timeout when it can not connect, so the reason is added to it
   * @protected
   */
  async acquireConnection() {
    try {
      return await this.pool.acquire();
    } catch (e) {
      if (this.connectError) {
        throw new Error(`Unable to connect to Db2: ${this.connectError.message || this.connectError}`);
      }
      throw e;
    }
  }

  /**
   * Acquires a connection from the pool, runs `fn`, and always releases the
   * connection back to the pool (on both success and failure).
   * @protected
   */
  async withConnection(fn) {
    const connection = await this.acquireConnection();

    try {
      return await fn(connection);
    } finally {
      await this.pool.release(connection);
    }
  }

  async testConnection() {
    await this.query('SELECT 1 FROM SYSIBM.SYSDUMMY1');
  }

  /**
   * `connection.query()` is not used, because it returns no rows and no error when the connection is
   * lost before the first row.
   * @protected
   */
  async runStatement(connection, sql, params) {
    const { queryTimeout } = this.config;
    const deadline = queryTimeout > 0 ? Date.now() + queryTimeout * 1000 : Infinity;
    const [result] = await connection.queryResult(sql, params);

    try {
      const metadata = result.getColumnMetadataSync();
      const rows = [];

      if (metadata.length > 0) {
        let batch;
        do {
          batch = await result.fetchN(FETCH_BATCH);
          for (const row of batch) {
            rows.push(row);
          }
          if (batch.length === FETCH_BATCH && Date.now() > deadline) {
            throw new Error(`The query was stopped: fetching its rows exceeded the time limit of ${queryTimeout} s.`);
          }
        } while (batch.length === FETCH_BATCH);
      }

      // An empty result still has columns. ibm_db drops the error of the first fetch when there are
      // none left, which happens when the connection is lost. It can also connect again by itself,
      // so that the next statement works.
      if (rows.length === 0 && (metadata.length > 0 || returnsRows(sql)) && result.getColumnMetadataSync().length === 0) {
        throw new Error('The Db2 connection was lost while the query was running.');
      }

      return { rows, metadata };
    } finally {
      await result.close();
    }
  }

  async query(query, values) {
    const { sql, params } = Db2Driver.normalizeParams(query, values);
    const { rows } = await this.withConnection((connection) => this.runStatement(connection, sql, params));
    return rows;
  }

  async downloadQueryResults(query, values, _options) {
    const { sql, params } = Db2Driver.normalizeParams(query, values);

    const { rows, metadata } = await this.withConnection((connection) => this.runStatement(connection, sql, params));
    return { rows, types: this.metadataToColumnTypes(metadata) };
  }

  quoteIdentifier(identifier) {
    return `"${identifier.replace(/"/g, '""')}"`;
  }

  metadataToColumnTypes(metadata) {
    return metadata.map((column) => ({
      name: column.SQL_DESC_NAME,
      type: this.toGenericType(column.SQL_DESC_TYPE_NAME, column.SQL_DESC_PRECISION, column.SQL_DESC_SCALE),
    }));
  }

  toGenericType(columnType, precision, scale) {
    const type = columnType.toLowerCase().trim();
    const genericType = Db2TypeToGenericType[type] || (type.startsWith('timestamp') ? 'timestamp' : 'text');
    // The base class adds the precision of decimals when it is enabled
    return genericType === 'decimal' ? super.toGenericType(genericType, precision, scale) : genericType;
  }

  informationSchemaQuery() {
    return `
      SELECT columns.colname AS "column_name",
             columns.tabname AS "table_name",
             RTRIM(columns.tabschema) AS "table_schema",
             columns.typename AS "data_type",
             CASE WHEN columns.keyseq IS NOT NULL THEN 'P' END AS "key_type"
      FROM syscat.columns AS columns
      WHERE ${NON_SYSTEM_SCHEMAS}
    `;
  }

  getSchemasQuery() {
    return `
      SELECT DISTINCT RTRIM(columns.tabschema) AS "schema_name"
      FROM syscat.tables AS columns
      WHERE ${NON_SYSTEM_SCHEMAS}
    `;
  }

  getTablesForSpecificSchemasQuery(schemasPlaceholders) {
    return `
      SELECT RTRIM(columns.tabschema) AS "schema_name", columns.tabname AS "table_name"
      FROM syscat.tables AS columns
      WHERE columns.tabschema IN (${schemasPlaceholders})
    `;
  }

  getColumnsForSpecificTablesQuery(conditionString) {
    return `
      SELECT columns.colname AS "column_name",
             columns.tabname AS "table_name",
             RTRIM(columns.tabschema) AS "schema_name",
             columns.typename AS "data_type"
      FROM syscat.columns AS columns
      WHERE ${conditionString}
    `;
  }

  primaryKeysQuery(conditionString) {
    return `
      SELECT RTRIM(columns.tabschema) AS "table_schema",
             columns.tabname AS "table_name",
             columns.colname AS "column_name"
      FROM syscat.columns AS columns
      WHERE columns.keyseq IS NOT NULL AND (${conditionString || NON_SYSTEM_SCHEMAS})
    `;
  }

  getColumnNameForSchemaName() {
    return 'columns.tabschema';
  }

  getColumnNameForTableName() {
    return 'columns.tabname';
  }

  async release() {
    await this.pool.drain();
    await this.pool.clear();
  }

  readOnly() {
    return true;
  }

  wrapQueryWithLimit(query) {
    query.query = `SELECT * FROM (${query.query}) AS t FETCH FIRST ${query.limit} ROWS ONLY`;
  }
}

module.exports = Db2Driver;
