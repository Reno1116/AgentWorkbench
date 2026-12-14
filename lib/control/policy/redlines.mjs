export const reasons = {
  R1: '目标路径超出工作区或属于受保护路径',
  R2: '目标或内容涉及凭据',
  R3: '命令涉及破坏性操作、发布或递归调用代理',
  R4: '出站请求或代发未获许可',
  R5: '命令涉及提权或持久化',
  R6: '修改授权控制文件需要完整权限和明确确认',
  R7: '目标属于其他房间',
};
export const credentialFile = /^(?:\.env(?!\.(?:example|sample|template)$).*|.*\.(?:pem|key|pfx|p12)|id_rsa.*|credentials.*|secrets.*|token.*\.json|\.npmrc|\.git-credentials)$/i;
export const credentialContent = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|AKIA|ghp_)/;
export const controlFile = /(?:^|\/)(?:lib\/control\/(?:policy(?:\/.*)?|approvals\.mjs|locks\.mjs)|\.claude\/settings[^/]*\.json|(?:CLAUDE|AGENTS)\.md|(?:broco|auto-run)(?:\.(?:ps1|bat|cmd|sh|js|mjs|exe|py))?)$/i;
export const destructiveExecutable = /^(?:format(?:\.com|\.exe)?|(?:diskpart|shutdown)(?:\.exe)?)$/i;
export const curlToShell = /(?:^|[\s;&|("'=])curl(?:\.exe)?\b[^|\r\n]*\|\s*(?:\S*[\\/])?(?:ba)?sh(?:\.exe)?\b/i;
export const literalScriptPipe = /(?:^|[;&|\r\n(])\s*(?:echo|printf|write-output)\s+(?:"([^"\r\n]*)"|'([^'\r\n]*)')\s*\|\s*(?:["']?(?:[^\s"';&|]*[\\/])?)(?:ba)?sh(?:\.exe)?(?=$|[\s"';&|)])/gi;
export const dynamicScript = /^(?:iex|invoke-expression|eval)$/i;
export const destructiveNpm = /^(?:publish|login)$/i;
export const destructiveGit = {
  push: /^/,
  remote: /(?:^|\s)add(?:\s|$)/i,
  reset: /(?:^|\s)--hard(?:\s|$)/i,
  clean: /^(?=.*(?:^|\s)-[a-z]*x[a-z]*(?:\s|$))(?=.*(?:^|\s)(?:-[a-z]*f[a-z]*|--force)(?:\s|$))/i,
};
// Get-Command is a lookup. The invocation operator, command shim and -Command remain launchers.
export const agentCommand = /(?:^|[;&|\r\n(]|\b(?:start-process|call|exec|(?<!get-)command|npx)\s+|[&.]\s*\(\s*(?:get-command|gcm)\s+(?:-name\s+)?)\s*(?:&\s*)?["']?(?:[^\s"';&|]*[\\/])?(?:claude(?:-gala|-me)?|codex(?:-gala|-me)?|gemini|agy|broco|auto-run)(?:\.(?:exe|cmd|bat|ps1|sh))?(?=$|[\s"';&|)])/i;
export const removeCommand = /(?:^|[\s("'=])(?:rm(?:\.exe)?|remove-item)\s+(.+)/i;
export const recursiveOption = /(?:^|\s)(?:-[a-z]*r[a-z]*|-recurse|--recursive)(?=\s|$)/i;
export const rootOperand = /(?:^|[\s=])["']?(?:[\\/]|[a-z]:[\\/]|~[\\/]?|\$home[\\/]?|\$env:userprofile[\\/]?|%userprofile%[\\/]?|\$env:homedrive\$env:homepath|(?:\/(?:home|users)|[a-z]:[\\/]users)(?:[\\/][^\\/\s"'*]+)?[\\/]?)(?:\*)?["']?(?=\s|$)/i;
export const privilegeCommand = /(?:^|[\s;&|("'=])(?:sudo|runas)(?:\.exe)?(?=$|[\s;&|)"'])|(?:^|[\s;&|("'=])(?:start-process\b[^;&|\r\n]*-verb\s+["']?runas\b|schtasks(?:\.exe)?\s+\/(?:create|change|delete|run|end)\b|new-service\b|sc(?:\.exe)?\s+create\b)|(?:currentversion[\\/]run(?:once)?)(?=$|[\s"'\\/])/i;
export const protectedCommandTarget = /(?:^|[\s"'=])((?:[^\s"';&|]*[\\/])?(?:lib[\\/]control[\\/](?:policy(?:[\\/][^\s"';&|]*)?|approvals\.mjs|locks\.mjs)|\.claude[\\/]settings[^\s"';&|]*\.json|(?:claude|agents)\.md|(?:broco|auto-run)(?:\.(?:ps1|bat|cmd|sh|js|mjs|exe|py))?))(?=$|[\s"';&|])/i;
export const agentExecutable = /^(?:claude(?:-gala|-me)?|codex(?:-gala|-me)?|gemini|agy|broco|auto-run)$/;

export const gitWorktreeCommand = /^(?:commit|rebase|merge|stash)$/i;
export const gitBranchCreation = {
  checkout: /^(?:-[bB]|--orphan(?:=|$))/,
  switch: /^(?:-[cC]|--(?:create|force-create|orphan)(?:=|$))/,
};
export const directOutboundCommand = /^dws$/i;
export const protectedSystemPath = /%APPDATA%|%USERPROFILE%\/(?:\.claude|\.ssh)|\$env:APPDATA|\$env:USERPROFILE\/(?:\.claude|\.ssh)|^[a-z]:\/windows(?:\/|$)|(?:^|\/)\.ssh(?:\/|$)|^~\/\.claude(?:\/|$)/i;

export function formatRedlinesPrompt() {
  return [
    '完整权限下，可在授权范围内自由读写和执行命令。',
    '严禁读取或泄露密钥凭据、破坏性删除、提权或持久化，以及自行执行 git push 或 npm publish。',
    '发布由工作台执行。完整权限下，用户直接请求只授权点名的步骤，未点名的前置步骤另行确认。',
    '严禁未授权外发、用 dws.exe 钉钉代发、递归调用代理或跨房间访问数据和工作树。',
    'R6 控制文件保护要求修改前取得明确确认。',
  ].join('\n');
}
