const { splitSql, castAggregates } = require('../sqlText');

const code = (sql) => splitSql(sql).filter((part) => part.isCode).map((part) => part.text).join('|');

describe('splitSql', () => {
  it('keeps all the text', () => {
    const sql = 'a \'b\'\'\' "c""d" -- d\n /* e /* f */ g */ h / i - j \'open';
    expect(splitSql(sql).map((part) => part.text).join('')).toBe(sql);
  });

  it('tells code from strings, names and nested comments', () => {
    expect(code('a \'b\'\'x\' c "d""e" f -- g\nh /* i /* j */ k */ l')).toBe('a | c | f |\nh | l');
  });

  it('takes the rest for text when it is not closed', () => {
    expect(code('a \'b')).toBe('a ');
    expect(code('a /* b /* c */ d')).toBe('a ');
  });
});

describe('castAggregates', () => {
  const avg = (x, over = '') => `CAST(avg(CAST(${x} AS DECFLOAT(34)))${over} AS DOUBLE)`;

  it.each([
    ['avg(x)', avg('x')],
    ['avg (DISTINCT x)', 'CAST(avg (DISTINCT CAST(x AS DECFLOAT(34))) AS DOUBLE)'],
    ['/* a */avg(/* b */ DISTINCT x)', '/* a */CAST(avg(/* b */ DISTINCT CAST(x AS DECFLOAT(34))) AS DOUBLE)'],
    ['avg(distinct(x))', 'CAST(avg(distinct CAST((x) AS DECFLOAT(34))) AS DOUBLE)'],
    ['sum(distinct(x))', 'sum(distinct((x)) + BIGINT(0))'],
    ['sum(a - b)', 'sum((a - b) + BIGINT(0))'],
    ['sum(CASE WHEN n = \')\' THEN x END)', 'sum((CASE WHEN n = \')\' THEN x END) + BIGINT(0))'],
    ['sum(sum(x)) OVER (ORDER BY y)', 'sum((sum((x) + BIGINT(0))) + BIGINT(0)) OVER (ORDER BY y)'],
    ['avg(avg(x)) OVER(PARTITION BY f(y)) + 1', `${avg(avg('x'), ' OVER(PARTITION BY f(y))')} + 1`],
    ['avg(sum(x))', avg('sum((x) + BIGINT(0))')],
    ['avg(coalesce(x, 0)) / sum(y)', `${avg('coalesce(x, 0)')} / sum((y) + BIGINT(0))`],
  ])('%s', (sql, expected) => {
    expect(castAggregates(sql)).toBe(expected);
    // A nested query is built on its own first
    expect(castAggregates(expected)).toBe(expected);
  });

  it.each([
    '\'sum(x)\'', '"sum(x)"', '-- avg(x)', 'checksum(x)', 'my.sum(x)', 'total_avg(x)', 'żsum(x)', 'sum', 'sum(x', 'count(x)', 'max(x)', 'SUM(x)', 'AVG(x)',
  ])('leaves %s alone', (sql) => {
    expect(castAggregates(sql)).toBe(sql);
  });
});
