"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {resolveDataDirectory}=require("../data-directory.cjs"),identity=require("../../../identity.json");
test("rebrand copies encrypted accounts privately without touching the source or replacing newer data",()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"nuuasify-migration-"));
 try {
  const legacy=path.join(root,identity.legacyDataDirectory);fs.mkdirSync(legacy,{mode:0o700});
  const content=JSON.stringify({accounts:[{id:"account",encryptedToken:"opaque-existing-ciphertext"}],settings:{desktopNotifications:true}});
  fs.writeFileSync(path.join(legacy,"accounts.json"),content,{mode:0o600});
  const directory=resolveDataDirectory(root),file=path.join(directory,"accounts.json");
  assert.equal(directory,path.join(root,"nuuasify"));assert.equal(fs.readFileSync(file,"utf8"),content);assert.equal(fs.readFileSync(path.join(legacy,"accounts.json"),"utf8"),content);
  assert.equal(fs.statSync(file).mode & 0o777,0o600);assert.equal(fs.statSync(directory).mode & 0o777,0o700);
  fs.writeFileSync(file,'{"accounts":[],"settings":{}}');resolveDataDirectory(root);
  assert.equal(JSON.parse(fs.readFileSync(file)).accounts.length,0);
  const isolated=path.join(root,"isolated");assert.equal(resolveDataDirectory(root,{override:isolated}),isolated);assert.equal(fs.existsSync(isolated),false);
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});
test("a malformed legacy store is preserved and never becomes the current store",()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"nuuasify-migration-invalid-"));
 try {
  const legacy=path.join(root,identity.legacyDataDirectory);fs.mkdirSync(legacy);fs.writeFileSync(path.join(legacy,"accounts.json"),'{}');
  assert.throws(()=>resolveDataDirectory(root),/이전 계정/);assert.equal(fs.existsSync(path.join(root,"nuuasify/accounts.json")),false);
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});
