/**
 * @license Apache-2.0
 * @fileoverview Helpers that change SQL text without touching its strings, names and comments.
 */

const TEXT_START = /'|"|--|\/\*/g;

// `sum` and `avg` that are not the end of a longer or qualified name. Cube writes them in lower case,
// so capitals keep a function in the SQL of a data model as it is.
const AGGREGATE_CALL = /(?<![\p{L}\p{N}_$#@.])(avg|sum)\s*\(/gu;

const endOfQuoted = (sql, start) => {
  const quote = sql[start];
  let end = sql.indexOf(quote, start + 1);
  // A doubled quote is a part of the text
  while (end !== -1 && sql[end + 1] === quote) {
    end = sql.indexOf(quote, end + 2);
  }
  return end === -1 ? sql.length : end + 1;
};

const endOfLineComment = (sql, start) => {
  const end = sql.indexOf('\n', start);
  return end === -1 ? sql.length : end;
};

// Db2 allows comments in comments, which a regular expression can not match
const endOfComment = (sql, start) => {
  const delimiters = /\/\*|\*\//g;
  delimiters.lastIndex = start;
  let depth = 0;
  for (let match = delimiters.exec(sql); match; match = delimiters.exec(sql)) {
    depth += match[0] === '/*' ? 1 : -1;
    if (depth === 0) {
      return delimiters.lastIndex;
    }
  }
  return sql.length;
};

/**
 * Splits SQL into code, and the strings, quoted names and comments between it. The parts joined
 * together are the original text.
 * @returns {{ text: string, isCode: boolean, offset: number }[]}
 */
const splitSql = (sql) => {
  const parts = [];
  const add = (from, to, isCode) => {
    if (to > from) {
      parts.push({ text: sql.slice(from, to), isCode, offset: from });
    }
  };

  let position = 0;
  while (position < sql.length) {
    TEXT_START.lastIndex = position;
    const match = TEXT_START.exec(sql);
    if (!match) {
      break;
    }
    const start = match.index;
    let end;
    if (match[0] === '--') {
      end = endOfLineComment(sql, start);
    } else {
      end = match[0] === '/*' ? endOfComment(sql, start) : endOfQuoted(sql, start);
    }
    add(position, start, true);
    add(start, end, false);
    position = end;
  }
  add(position, sql.length, true);

  return parts;
};

const closingParenthesis = (code, start) => {
  let depth = 1;
  for (let i = start; i < code.length; i += 1) {
    if (code[i] === '(') {
      depth += 1;
    } else if (code[i] === ')') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
};

/**
 * Db2 averages integers to an integer, and sums them to an INTEGER that overflows after 2147483647.
 *
 * `+ BIGINT(0)` makes a sum of integers a BIGINT, and keeps decimals and floating-point numbers what
 * they are. An average is calculated in decimals. It is a DOUBLE at the end, because Cube Store keeps
 * only 5 digits after the point of a decimal, and Db2 can not divide by a decimal with many of them.
 */
const castAggregates = (sql) => {
  // The same length as `sql`, so that positions in both are equal. Comments count as spaces.
  const code = splitSql(sql)
    .map(({ text, isCode }) => (isCode ? text : (/^['"]/.test(text) ? '\0' : ' ').repeat(text.length)))
    .join('');
  const opening = [];
  const closing = [];

  for (const match of code.matchAll(AGGREGATE_CALL)) {
    const afterParenthesis = match.index + match[0].length;
    const end = closingParenthesis(code, afterParenthesis);
    const start = afterParenthesis + code.slice(afterParenthesis).match(/^\s*(?:(?:DISTINCT|ALL)\b\s*)?/i)[0].length;
    const argument = code.slice(start, end);

    if (end !== -1 && match[1] === 'sum' && !argument.endsWith(') + BIGINT(0)')) {
      opening.push([start, '(']);
      closing.unshift([end, ') + BIGINT(0)']);
    }

    // A nested query has been through this already
    if (end !== -1 && match[1] === 'avg' && !/^CAST\([\s\S]* AS DECFLOAT\(34\)\)$/.test(argument)) {
      const window = code.slice(end + 1).match(/^\s*OVER\s*\(/i);
      const windowEnd = window ? closingParenthesis(code, end + 1 + window[0].length) : end;
      if (windowEnd !== -1) {
        // `DISTINCT(x)` needs no space before its argument, but `DISTINCT CAST(` does
        const space = /\w/.test(code[start - 1]) ? ' ' : '';
        opening.push([match.index, 'CAST('], [start, `${space}CAST(`]);
        closing.unshift([end, ' AS DECFLOAT(34))'], [windowEnd + 1, ' AS DOUBLE)']);
      }
    }
  }

  // At the same position an outer call opens first and closes last. `sort` keeps that order.
  let position = 0;
  let result = '';
  [...closing, ...opening].sort(([a], [b]) => a - b).forEach(([offset, text]) => {
    result += sql.slice(position, offset) + text;
    position = offset;
  });
  return result + sql.slice(position);
};

module.exports = { splitSql, castAggregates };
