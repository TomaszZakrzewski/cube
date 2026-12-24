# Cube IBM Db2 Database Driver

Db2 driver for Cube, for Db2 11.1 and later on Linux, UNIX and Windows. It is based on the Oracle
driver. Cube finds it by its name when `CUBEJS_DB_TYPE=db2`.

## Docker

```bash
docker build -t cube-db2:latest .
```

`--build-arg CUBE_IMAGE=cubejs/cube:<version>` picks another Cube version. The image must run on
`linux/amd64`. Installing `ibm_db` downloads the IBM ODBC and CLI Driver, which is under IBM's own
license.

## Configuration

| Variable | Description |
| --- | --- |
| `CUBEJS_DB_TYPE` | `db2` |
| `CUBEJS_DB_HOST` | Host |
| `CUBEJS_DB_PORT` | Port, `50000` by default |
| `CUBEJS_DB_NAME` | Database name |
| `CUBEJS_DB_USER`, `CUBEJS_DB_PASS` | Credentials. They can not contain `;` |
| `CUBEJS_DB_SSL` | `true` to connect with TLS |
| `CUBEJS_DB_SSL_CA` | Path to the server certificate |
| `CUBEJS_DB_MAX_POOL` | Maximum number of connections, `8` by default |
| `CUBEJS_DB_QUERY_TIMEOUT` | Time limit of a query, `10m` by default |

Db2 stops a query about a second after the time limit (SQL0952N). Fetching its rows has the same
limit. The driver passes the limit to the Db2 CLI as `QueryTimeout`, unless `connectionString` has
that keyword.

`ibm_db` runs at most 4 statements at the same time in a process, even with a larger pool. Set
`UV_THREADPOOL_SIZE` to raise it.

## Numbers

- Db2 averages integers to an integer, and fails when a sum of an `INTEGER` column passes 2147483647.
  The driver therefore turns `avg(x)` into `CAST(avg(CAST(x AS DECFLOAT(34))) AS DOUBLE)`, and `sum(x)`
  into `sum((x) + BIGINT(0))`. This includes the SQL of the data model. Write `AVG` or `SUM` in capitals
  there to keep a function as it is.
- Use `INTEGER(x)` to sum a `BOOLEAN` column.
- A division of two counts or integer sums is a division of integers. Write `DECFLOAT({a}) / {b}` in the
  data model; `1.0 * {a} / {b}` works too, but keeps fewer digits.
- Do the same when an integer sum is divided by a decimal with many digits after the point. As the sum is a
  `BIGINT`, Db2 keeps about 12 digits less the scale of that decimal: from a scale of 12 the result is cut
  to a whole number, and above it the query fails (SQL0419N).
- `number`, `min` and `max` measures are compared as numbers when the filter value is one.
- Filter values keep all their digits. A `REAL` column is not equal to a fraction like `0.1`, as in Db2
  itself; compare `DECIMAL({CUBE}.x, 9, 2)` instead.

## Limitations

- The source database is read-only: pre-aggregations are built in Cube Store.
- `ibm_db` reads `DECIMAL` and `DECFLOAT` as JavaScript numbers, so digits after about the 15th are lost.
- Db2 folds unquoted names to upper case. Quote lower case names in the data model.
- Custom granularities can not mix months or years with shorter units.
- Approximate distinct counts are not supported.
- "Ends with" filters ignore spaces at the end of the column and of the value, because `CHAR` columns
  are padded. A value of only spaces therefore matches every text.

## Tests

```bash
docker build --target test .
```

They check the generated SQL and the driver with a fake connection. They do not need a database, and
so do not prove that Db2 accepts the SQL.
