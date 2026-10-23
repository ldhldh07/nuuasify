"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {documentText}=require("../document-content.cjs");
test("ADF content becomes bounded plain text in document order without interpreting markup",()=>{
  const result=documentText({type:"doc",content:[{type:"paragraph",content:[{type:"text",text:"Hello "},{type:"mention",attrs:{text:"@Test"}}]},{type:"paragraph",content:[{type:"text",text:"<script>data</script>",marks:[{type:"link",attrs:{href:"https://example.com"}}]}]}]});
  assert.equal(result.text,"Hello @Test\n<script>data</script> (https://example.com)");assert.equal(result.truncated,false);
  assert.deepEqual(documentText({text:"x".repeat(30)},10),{text:"x".repeat(10),truncated:true});
  assert.deepEqual(documentText(null),{text:"",truncated:false});
});
