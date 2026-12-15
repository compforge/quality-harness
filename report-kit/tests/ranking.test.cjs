const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {runInThisContext} = require('node:vm');
const {join} = require('node:path');
runInThisContext(readFileSync(join(__dirname, '../trajectory/ranking.js'), 'utf8'));

test('both score directions keep missing evidence last and ties stable', () => {
  const items = [null, 90, 0, 90, 10].map((value,id) => ({score:{value}, id}));
  const ids = desc => [...items].sort((a,b)=>rkRankOrder(a,b,desc)).map(r=>r.id);
  assert.deepEqual(ids(false), [2,4,1,3,0]);
  assert.deepEqual(ids(true), [1,3,4,2,0]);
  assert.equal(rkPoints(items[2].score), '0.0');
  assert.equal(rkPoints(null), '—');
});
