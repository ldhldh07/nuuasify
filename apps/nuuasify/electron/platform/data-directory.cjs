"use strict";
const fs=require("node:fs"),path=require("node:path"),{randomUUID}=require("node:crypto");
const identity=require("../../identity.json");

function resolveDataDirectory(appData,{override}={}) {
  if (override) return override;
  const directory=path.join(appData,identity.dataDirectory);
  const destination=path.join(directory,"accounts.json");
  const source=path.join(appData,identity.legacyDataDirectory,"accounts.json");
  if (fs.existsSync(destination) || !fs.existsSync(source)) return directory;
  const sourceStat=fs.lstatSync(source);
  if (!sourceStat.isFile() || sourceStat.uid!==process.getuid()) throw new Error("이전 계정 파일의 소유자와 형식을 확인해 주세요.");
  const serialized=fs.readFileSync(source,"utf8");
  const data=JSON.parse(serialized);
  if (!Array.isArray(data.accounts)) throw new Error("이전 계정 파일을 확인하지 못했어요. 원본은 보존되어 있습니다.");
  fs.mkdirSync(directory,{recursive:true,mode:0o700});
  const directoryStat=fs.lstatSync(directory);
  if (!directoryStat.isDirectory() || directoryStat.uid!==process.getuid() || directoryStat.mode & 0o077) throw new Error("계정 저장 폴더는 현재 사용자만 접근할 수 있어야 해요.");
  const temporary=path.join(directory,`.account-migration-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary,serialized,{flag:"wx",mode:0o600});
    // Link creates the complete destination atomically, without overwriting a racing writer.
    try { fs.linkSync(temporary,destination); } catch(cause) { if (cause.code!=="EEXIST") throw cause; }
  } finally { fs.rmSync(temporary,{force:true}); }
  return directory;
}
module.exports={resolveDataDirectory};
