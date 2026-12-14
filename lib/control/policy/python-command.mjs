// Policy view only. Keep the original command for execution, audit and approval keys.
const python = String.raw`(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?(?:[ \t]+(?:-[BIuEsSqO]+|-3|-X[ \t]+utf8))*`;
const stdin = new RegExp(String.raw`(@'\r?\n)((?:(?!^'@)[^\n]*\n)*)(^'@[ \t]*\|[ \t]*` + python + String.raw`[ \t]+-)(?=$|[\s";|&])`, 'gm');
const inline = new RegExp(String.raw`((?:^|[;"|&])[ \t]*` + python + String.raw`[ \t]+-c[ \t]+)\\"([^"\r\n]*)\\"(?="(?:$|[ \t]*[;&|]))`);
const launcher = /^\s*(?:"(?:[^"\r\n]*[\\/])?(?:pwsh|powershell)(?:\.exe)?"|(?:pwsh|powershell)(?:\.exe)?)\s+(?:-NoProfile\s+)?-Command\s+"/i;

// Only literal membership lists. Leave calls (including subprocess argv), paths,
// interpolations, nested expressions and shell separators visible to the policy.
const membership = /\bin[ \t]*\([ \t]*(?:'[\w.-]+'|"[\w.-]+")(?:[ \t]*,[ \t]*(?:'[\w.-]+'|"[\w.-]+"))+[ \t]*,?[ \t]*\)/g;

const launches = /\b(?:os\.(?:system|popen)|subprocess\.(?:run|call|Popen|check_call|check_output|getoutput|getstatusoutput))\s*\(\s*/g;
const literal = /^(?:'([^'\\\r\n]*)'|"([^"\\\r\n]*)")\s*/;

// Produce a second policy input for literal child commands. Never run Python.
function childCommand(input) {
  const end = input.startsWith('[') ? ']' : input.startsWith('(') ? ')' : '';
  if (end) input = input.slice(1).trimStart();
  const words = [];
  while (input) {
    const token = literal.exec(input);
    if (!token) return;
    words.push(token[1] ?? token[2]);
    input = input.slice(token[0].length);
    if (!end) return /^[,)]/.test(input) ? words[0] : undefined;
    if (input.startsWith(end)) {
      if (!/^\s*[,)]/.test(input.slice(1))) return;
      return words.map(word => /\s/.test(word) ? JSON.stringify(word) : word).join(' ');
    }
    if (!input.startsWith(',')) return;
    input = input.slice(1).trimStart();
  }
}

export function pythonCommandView(command) {
  const paths = [];
  const children = [];
  let review = false;
  function inspect(source) {
    for (const [, , target] of source.matchAll(/(?<![\w.])(?:open|io\.open|(?:pathlib\.)?Path)\s*\(\s*[rub]*(['"])([^'"\r\n]+)\1/g)) {
      paths.push({ target, mutates: true });
    }
    for (const match of source.matchAll(launches)) {
      const child = childCommand(source.slice(match.index + match[0].length));
      if (child) children.push(child);
      else review = true;
    }
    return source.replace(membership, list => list.replace('(', '[').replace(')', ']'))
      .replace(/^([ \t]*(?:async[ \t]+)?with[ \t]+[^\r\n]+[ \t]+as[ \t]+[a-zA-Z]):(?=[ \t]*(?:#.*)?$)/gm, '$1');
  }

  let view = command.replace(stdin, (_, before, source, after) => before + inspect(source) + after);
  if (launcher.test(view)) {
    // Codex escapes the inner -c delimiters for display. Separate tokens so
    // neither the leading backslash nor a quoted opaque script becomes a path.
    view = view.replace(inline, (_, prefix, source) => prefix + ' ' + inspect(source) + ' ');
  }
  return { view: [view, ...children].join('\n'), paths, review };
}
