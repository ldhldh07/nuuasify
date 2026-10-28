import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

// electron-builder 26은 lzma(ULMO) DMG를 만들지 못해 빌드 후 hdiutil로 다시 압축한다.
// 서명·공증한 배포본은 변환하면 서명이 깨지므로 로컬 DMG에만 쓴다.
const root=fileURLToPath(new URL("..",import.meta.url));
const dist=path.join(root,"dist");
for (const name of (await fs.readdir(dist)).filter(name=>name.endsWith(".dmg"))) {
  const source=path.join(dist,name), output=path.join(dist,`${name}.ulmo.dmg`);
  await fs.rm(output,{force:true});
  execFileSync("/usr/bin/hdiutil",["convert",source,"-format","ULMO","-o",output,"-quiet"],{stdio:"inherit"});
  await fs.rename(output,source);
  await fs.rm(`${source}.blockmap`,{force:true});
  console.log(`${name} ${((await fs.stat(source)).size/1e6).toFixed(1)}MB`);
}
