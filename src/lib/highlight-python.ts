const KEYWORDS = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue',
  'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from',
  'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not',
  'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
]);

const CONSTANTS = new Set(['None', 'True', 'False']);

const SELF_NAMES = new Set(['self', 'cls']);

const BUILTINS = new Set([
  'abs', 'all', 'any', 'bool', 'bytes', 'callable', 'chr', 'dict', 'dir',
  'divmod', 'enumerate', 'filter', 'float', 'format', 'frozenset', 'getattr',
  'hasattr', 'hash', 'hex', 'id', 'input', 'int', 'isinstance', 'issubclass',
  'iter', 'len', 'list', 'map', 'max', 'min', 'next', 'object', 'oct', 'open',
  'ord', 'pow', 'print', 'property', 'range', 'repr', 'reversed', 'round',
  'set', 'setattr', 'slice', 'sorted', 'staticmethod', 'str', 'sum', 'super',
  'tuple', 'type', 'vars', 'zip', 'Exception', 'ValueError', 'TypeError',
  'KeyError', 'IndexError', 'RuntimeError',
]);

const TOKEN_RE =
  /(#[^\n]*)|((?:[fFrRbBuU]{0,2})(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'))|(@[A-Za-z_]\w*)|(\b(?:0[xXbBoO][\da-fA-F_]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)\b)|(\b[A-Za-z_]\w*\b)|(->|==|!=|<=|>=|\+=|-=|\*=|\/=|\/\/|\*\*|[+\-*/%=<>|&^~])/g;

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function span(cls: string, text: string): string {
  return `<span class="${cls}">${escapeHtml(text)}</span>`;
}

export function highlightPython(code: string): string {
  let out = '';
  let lastIndex = 0;
  let expectName: 'def' | 'class' | null = null;

  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = TOKEN_RE.exec(code)) !== null) {
    if (match.index > lastIndex) {
      const gap = code.slice(lastIndex, match.index);
      out += escapeHtml(gap);
      if (/\S/.test(gap)) expectName = null;
    }

    const [full, comment, str, decorator, num, word, op] = match;

    if (comment) {
      out += span('py-comment', comment);
      expectName = null;
    } else if (str) {
      out += span('py-string', str);
      expectName = null;
    } else if (decorator) {
      out += span('py-decorator', decorator);
      expectName = null;
    } else if (num) {
      out += span('py-number', num);
      expectName = null;
    } else if (word) {
      if (expectName === 'def') {
        out += span('py-func', word);
        expectName = null;
      } else if (expectName === 'class') {
        out += span('py-class', word);
        expectName = null;
      } else if (KEYWORDS.has(word)) {
        out += span('py-keyword', word);
        expectName = word === 'def' || word === 'class' ? word : null;
      } else if (CONSTANTS.has(word)) {
        out += span('py-constant', word);
      } else if (SELF_NAMES.has(word)) {
        out += span('py-self', word);
      } else if (BUILTINS.has(word)) {
        out += span('py-builtin', word);
      } else {
        const after = code.slice(TOKEN_RE.lastIndex);
        if (/^[ \t]*\(/.test(after)) {
          out += span('py-func', word);
        } else {
          out += escapeHtml(word);
        }
      }
    } else if (op) {
      out += span('py-op', op);
      expectName = null;
    } else {
      out += escapeHtml(full);
    }

    lastIndex = TOKEN_RE.lastIndex;
  }

  if (lastIndex < code.length) {
    out += escapeHtml(code.slice(lastIndex));
  }

  // Keep scrollable height aligned with textarea when code ends in a newline.
  if (code.endsWith('\n')) {
    out += ' ';
  }

  return out;
}
