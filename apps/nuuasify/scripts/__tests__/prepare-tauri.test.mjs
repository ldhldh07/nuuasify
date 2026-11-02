import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { prepareSources } from "../prepare-tauri.mjs";

test("native resources stage only browser sources and notices, excluding credentials, symlinks and Node services", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nuuasify-native-stage-"));
  t.after(() => fs.rm(root, {recursive:true,force:true}));
  const files = {"desktop.html":'<meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="connect-src none"><script type="module" src="desktop/app.js"></script>',"desktop.css":"body{}","desktop/app.js":"export const ui=true;","desktop/__tests__/private.js":"must-not-ship","domain/value.js":"export const value=1;","assets/icon.png":"png","assets/accounts.json":"private","accounts.json":"private","runtime/service.cjs":"must-not-ship","THIRD_PARTY_NOTICES.md":"notices","scripts/install-cli.sh":"#!/bin/sh\n"};
  for(const [name,data] of Object.entries(files)){await fs.mkdir(path.dirname(path.join(root,name)),{recursive:true});await fs.writeFile(path.join(root,name),data);}
  await fs.symlink(path.join(root,"accounts.json"),path.join(root,"desktop/leak.js"));
  const staged=await prepareSources(root);
  assert.deepEqual((await fs.readdir(staged.resources)).sort(),["THIRD_PARTY_NOTICES.md","install-cli.sh"]);
  for(const file of["desktop/leak.js","desktop/__tests__/private.js","assets/accounts.json","runtime/service.cjs"])
    await assert.rejects(fs.access(path.join(staged.frontend,file)),{code:"ENOENT"});
  assert.doesNotMatch(await fs.readFile(path.join(staged.frontend,"desktop.html"),"utf8"),/Content-Security-Policy/);
  assert.equal(await fs.readFile(path.join(staged.frontend,"domain/value.js"),"utf8"),files["domain/value.js"]);
  await fs.mkdir(path.join(staged.resources,"service"));
  await fs.writeFile(path.join(staged.resources,"service/stale.cjs"),"old backend");
  await prepareSources(root);
  await assert.rejects(fs.access(path.join(staged.resources,"service")),{code:"ENOENT"});
});

test("actual production staging and Tauri configuration contain no backend JavaScript or external Node binary", async t=>{
  const outputRoot=await fs.mkdtemp(path.join(os.tmpdir(),"nuuasify-native-real-"));
  t.after(()=>fs.rm(outputRoot,{recursive:true,force:true}));
  const root=fileURLToPath(new URL("../../",import.meta.url));
  const {resources}=await prepareSources(root,{outputRoot});
  assert.deepEqual((await fs.readdir(resources)).sort(),["THIRD_PARTY_NOTICES.md","install-cli.sh"]);
  const config=JSON.parse(await fs.readFile(path.join(root,"src-tauri/tauri.conf.json"),"utf8"));
  assert.equal(config.bundle.externalBin,undefined);
  assert.doesNotMatch(JSON.stringify(config.bundle.resources),/service|node_modules/);
});
