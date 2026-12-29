import {test} from 'node:test';
import assert from 'node:assert/strict';
import {nonGotoSql,sourceCountSql} from '../src/lib/citation-policy.js';
const {PGlite}=await import(process.env.PGLITE_MODULE||'@electric-sql/pglite');

test('source aggregation preserves the receipt, removes opaque Google links and counts final URLs per Google answer',async()=>{
 const db=new PGlite();
 try{
  await db.exec(`CREATE TABLE runs(id int,engine text);
  CREATE TABLE citations(id int,run_id int,url text,original_url text,resolution_status text);
  INSERT INTO runs VALUES(1,'ai_mode'),(2,'ai_mode'),(3,'ai_overview'),(4,'gemini');
  INSERT INTO citations VALUES
   (1,1,'https://google.com/goto?url=abc',NULL,NULL),
   (2,1,'https://www.google.com/goto/a',NULL,'unresolved'),
   (3,1,'https://example.org/page','https://google.com/goto?url=t','resolved'),
   (4,1,'https://example.org/page',NULL,'direct'),
   (5,2,'https://example.org/page',NULL,'direct'),
   (6,3,'https://site.example/goto',NULL,NULL),
   (7,3,'https://google.com/finance',NULL,'direct'),
   (8,3,'https://google.com/goto-more',NULL,'direct'),
   (9,3,'https://google.com.example.org/goto',NULL,'direct'),
   (10,4,'https://example.org/page',NULL,'direct'),
   (11,4,'https://example.org/page',NULL,'direct');`);
  const {rows}=await db.query(`SELECT r.engine,${sourceCountSql}::int AS hits
    FROM citations c JOIN runs r ON r.id=c.run_id WHERE ${nonGotoSql} GROUP BY 1 ORDER BY 1`);
  assert.deepEqual(rows,[{engine:'ai_mode',hits:2},{engine:'ai_overview',hits:4},{engine:'gemini',hits:2}]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM citations')).rows[0].n,11);
 }finally{await db.close();}
});
