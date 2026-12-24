const mockOpen = jest.fn();
jest.mock('ibm_db', () => ({ open: mockOpen }));

const Db2Driver = require('..');

const config = { host: 'localhost', database: 'testdb', user: 'u', password: 'p', dataSource: 'default' };

const column = (name, type = 'INTEGER') => (
  { SQL_DESC_NAME: name, SQL_DESC_TYPE_NAME: type, SQL_DESC_PRECISION: 10, SQL_DESC_SCALE: 2 }
);

// Like ibm_db: rows come in batches, and `columnsAfter` is what is left of the metadata after a fetch
const fakeResult = (rows, { columns = [column('a')], columnsAfter = columns } = {}) => {
  let fetched = false;
  let position = 0;
  return {
    getColumnMetadataSync: jest.fn(() => (fetched ? columnsAfter : columns)),
    fetchN: jest.fn(async (count) => {
      fetched = true;
      position += count;
      return rows.slice(position - count, position);
    }),
    close: jest.fn().mockResolvedValue(false),
  };
};

describe('Db2Driver', () => {
  let connection;
  let driver;

  beforeEach(() => {
    connection = {
      queryResult: jest.fn(async () => [fakeResult([{ a: 1 }]), []]),
      close: jest.fn().mockResolvedValue(true),
    };
    mockOpen.mockReset().mockResolvedValue(connection);
    driver = new Db2Driver(config);
  });

  afterEach(() => driver.release());

  describe('connection string', () => {
    it('is built from the config', () => {
      expect(driver.connectionString).toBe(
        'DATABASE=testdb;HOSTNAME=localhost;PORT=50000;PROTOCOL=TCPIP;UID=u;PWD=p;QueryTimeout=600;'
      );
    });

    it('takes the time limit from CUBEJS_DB_QUERY_TIMEOUT', () => {
      process.env.CUBEJS_DB_QUERY_TIMEOUT = '2m';
      try {
        expect(new Db2Driver(config).connectionString).toMatch(/;QueryTimeout=120;$/);
      } finally {
        delete process.env.CUBEJS_DB_QUERY_TIMEOUT;
      }
      expect(new Db2Driver({ ...config, queryTimeout: 5 }).connectionString).toMatch(/;QueryTimeout=5;$/);
    });

    it('adds the time limit to a given connection string that has none', () => {
      const from = (connectionString) => new Db2Driver({ ...config, connectionString }).connectionString;
      expect(from('DATABASE=x;HOSTNAME=y')).toBe('DATABASE=x;HOSTNAME=y;QueryTimeout=600;');
      expect(from('DATABASE=x;querytimeout=7;')).toBe('DATABASE=x;querytimeout=7;');
    });

    it('supports TLS', () => {
      expect(Db2Driver.buildConnectionString({ ...config, ssl: true, sslCa: '/ca.pem' }))
        .toContain('Security=SSL;SSLServerCertificate=/ca.pem;');
    });

    it('rejects values that would add keywords', () => {
      expect(() => Db2Driver.buildConnectionString({ ...config, password: 'a;HOSTNAME=x' })).toThrow(/PWD/);
    });
  });

  describe('normalizeParams', () => {
    it('keeps values that are bound once as markers', () => {
      expect(Db2Driver.normalizeParams('a = ? AND b = ?', ['x', 1])).toEqual({ sql: 'a = ? AND b = ?', params: ['x', 1] });
    });

    it('renders repeated values as escaped constants', () => {
      expect(Db2Driver.normalizeParams('SELECT f(?) WHERE b = ? GROUP BY f(?)', ['o\'x', 'y', 'o\'x']))
        .toEqual({ sql: 'SELECT f(\'o\'\'x\') WHERE b = ? GROUP BY f(\'o\'\'x\')', params: ['y'] });
    });

    it('does not take a question mark in a string, name or comment for a marker', () => {
      const sql = 'SELECT \'it\'\'s ?\', "?" /* ? */ -- ?\nWHERE a = ?';
      expect(Db2Driver.normalizeParams(sql, ['x'])).toEqual({ sql, params: ['x'] });
    });

    it('does not take a question mark in a nested comment for a marker', () => {
      const sql = 'SELECT /* a /* b */ ? */ ? FROM t';
      // Db2 CLI would count the one in the comment too
      expect(Db2Driver.normalizeParams(sql, ['x'])).toEqual({ sql: 'SELECT /* a /* b */   */ ? FROM t', params: ['x'] });
    });

    it('rejects a different number of markers and values', () => {
      expect(() => Db2Driver.normalizeParams('a = ? AND b = ?', ['x'])).toThrow(/2 parameter markers.*1 value/);
      expect(() => Db2Driver.normalizeParams('a = ?', ['x', 'y'])).toThrow(/1 parameter markers.*2 value/);
      expect(() => Db2Driver.normalizeParams('a = ?')).toThrow(/1 parameter markers.*0 value/);
    });

    it('renders a row limit as a constant', () => {
      expect(Db2Driver.normalizeParams('a = ? FETCH FIRST ? ROWS ONLY', ['x', '100']))
        .toEqual({ sql: 'a = ? FETCH FIRST 100 ROWS ONLY', params: ['x'] });
      expect(() => Db2Driver.normalizeParams('FETCH FIRST ? ROWS ONLY', ['1 ROWS'])).toThrow(/Invalid row limit/);
    });
  });

  it('runs a query and returns the connection to the pool', async () => {
    expect(await driver.query('SELECT ?', ['x'])).toEqual([{ a: 1 }]);
    connection.queryResult.mockImplementation(async (sql) => {
      if (sql === 'BAD') {
        throw new Error('SQL0104N');
      }
      return [fakeResult([{ X: 1 }]), []];
    });
    await expect(driver.query('BAD')).rejects.toThrow('SQL0104N');
    expect(driver.pool.borrowed).toBe(0);
  });

  it('reports why it can not connect, without retrying in a tight loop', async () => {
    mockOpen.mockRejectedValue(new Error('SQL30082N  Security processing failed'));
    const failing = new Db2Driver({ ...config, pool: { acquireTimeoutMillis: 400 } });
    await expect(failing.query('SELECT 1')).rejects.toThrow('Unable to connect to Db2: SQL30082N');
    expect(mockOpen.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it('downloads rows with types and closes the result', async () => {
    const columns = [
      ['ID', 'BIGINT'], ['PRICE', 'DECIMAL'], ['AT', 'TIMESTAMP'], ['OK', 'BOOLEAN'], ['NAME', 'VARCHAR'], ['X', 'CHAR () FOR BIT DATA'],
    ].map(([name, type]) => column(name, type));
    const result = fakeResult([{ ID: '1' }], { columns });
    // The connection check of the pool comes first
    connection.queryResult.mockImplementation(async (sql) => [sql.includes('SYSDUMMY1') ? fakeResult([{ 1: 1 }]) : result, []]);

    const { rows, types } = await driver.downloadQueryResults('SELECT 1', [], {});
    expect(rows).toEqual([{ ID: '1' }]);
    expect(types.map(t => t.type)).toEqual(['bigint', 'decimal', 'timestamp', 'boolean', 'text', 'text']);
    expect(result.close).toHaveBeenCalledTimes(1);

    const failing = fakeResult([], { columns });
    failing.fetchN.mockRejectedValue(new Error('fetch failed'));
    connection.queryResult.mockImplementation(async (sql) => [sql.includes('SYSDUMMY1') ? fakeResult([{ 1: 1 }]) : failing, []]);
    await expect(driver.downloadQueryResults('SELECT 1', [], {})).rejects.toThrow('fetch failed');
    expect(failing.close).toHaveBeenCalledTimes(1);
  });

  it('fetches all batches, in order', async () => {
    const rows = Array.from({ length: 250 }, (_, a) => ({ a }));
    connection.queryResult.mockImplementation(async () => [fakeResult(rows), []]);
    expect(await driver.query('SELECT a FROM t')).toEqual(rows);
    expect((await driver.downloadQueryResults('SELECT a FROM t', [], {})).rows).toEqual(rows);
  });

  describe('a connection lost while a query runs', () => {
    // ibm_db drops the error of the first fetch, and what is left is a result without columns
    const lost = () => fakeResult([], { columnsAfter: [] });

    it.each(['query', 'downloadQueryResults'])('is an error of %s, not an empty result', async (method) => {
      const result = lost();
      connection.queryResult.mockImplementation(async (sql) => [sql.includes('SYSDUMMY1') ? fakeResult([{ 1: 1 }]) : result, []]);
      await expect(driver[method]('SELECT a FROM t', [], {})).rejects.toThrow(/connection was lost/);
      expect(result.close).toHaveBeenCalledTimes(1);
      expect(driver.pool.borrowed).toBe(0);
    });

    it('is an error when it is lost before the fetch', async () => {
      connection.queryResult.mockImplementation(async () => [fakeResult([], { columns: [] }), []]);
      await expect(driver.runStatement(connection, '/* x */ (SELECT 1 FROM t)', [])).rejects.toThrow(/connection was lost/);
    });

    it('is not mistaken for an empty result, or a statement without one', async () => {
      connection.queryResult.mockResolvedValueOnce([fakeResult([]), []]);
      expect((await driver.runStatement(connection, 'SELECT a FROM t', [])).rows).toEqual([]);
      connection.queryResult.mockResolvedValueOnce([fakeResult([], { columns: [] }), []]);
      expect((await driver.runStatement(connection, 'CREATE TABLE t (a INT)', [])).rows).toEqual([]);
    });
  });

  it('stops fetching when the time limit is over', async () => {
    const result = fakeResult([]);
    // Endless rows
    result.fetchN.mockImplementation(async (count) => {
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      return Array(count).fill({ a: 1 });
    });
    connection.queryResult.mockResolvedValue([result, []]);
    const limited = new Db2Driver({ ...config, queryTimeout: 0.2 });
    await expect(limited.runStatement(connection, 'SELECT a FROM t', [])).rejects.toThrow(/time limit of 0.2 s/);
    expect(result.close).toHaveBeenCalledTimes(1);
  });

  it('escapes quotes in identifiers', () => {
    expect(driver.quoteIdentifier('a"b')).toBe('"a""b"');
  });

  it('groups columns into the schema with primary keys', async () => {
    connection.queryResult.mockImplementation(async () => [fakeResult([
      { table_schema: 'APP', table_name: 'ORDERS', column_name: 'ID', data_type: 'INTEGER', key_type: 'P' },
      { table_schema: 'APP', table_name: 'ORDERS', column_name: 'STATUS', data_type: 'VARCHAR', key_type: null },
    ]), []]);
    expect(await driver.tablesSchema()).toEqual({
      APP: {
        ORDERS: [
          { name: 'ID', type: 'INTEGER', attributes: ['primaryKey'] },
          { name: 'STATUS', type: 'VARCHAR', attributes: [] },
        ],
      },
    });
  });
});
