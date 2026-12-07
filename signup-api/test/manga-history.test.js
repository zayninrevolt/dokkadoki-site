'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { approvedMonthlyHistory } = require('../manga-ranking');

test('history covers exactly six completed months across a year boundary and exposes only approved snapshots', async () => {
  const pool = { async query(sql, values) {
    assert.match(sql, /status = 'approved'/);
    assert.match(sql, /month >= \? AND month <= \?/);
    assert.deepEqual(values, ['2026-08', '2027-01']);
    return [[
      { month: '2027-01', rankings_json: JSON.stringify([{ title: 'Approved manga', count: 4 }]) },
      { month: '2026-12', rankings_json: '[]' },
    ]];
  } };
  assert.deepEqual(await approvedMonthlyHistory({ pool, now: new Date('2027-02-28T12:00:00Z') }), [
    { month: '2027-01', published: true, requests: [{ title: 'Approved manga', count: 4 }] },
    { month: '2026-12', published: true, requests: [] },
    { month: '2026-11', published: false, requests: [] },
    { month: '2026-10', published: false, requests: [] },
    { month: '2026-09', published: false, requests: [] },
    { month: '2026-08', published: false, requests: [] },
  ]);
});

test('HTTP history returns six months without publishing pending or rejected rankings', async (t) => {
  const { createReviewFixture } = require('./manga-review-fixture.cjs');
  const app = await createReviewFixture();
  t.after(() => app.close());
  for (const status of ['pending', 'rejected', 'approved']) {
    app.state.status = status;
    const response = await fetch(app.base + '/api/requests?history=6');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.months.length, 6);
    assert.equal(body.months[0].published, status === 'approved');
    assert.deepEqual(body.months[0].requests, status === 'approved' ? app.rankings : []);
    assert.ok(body.months.slice(1).every((month) => !month.published && !month.requests.length));
  }
  assert.equal(app.state.updates, 0);
  for (const value of ['0', '7', '1000', '6junk', '', '6&history=5']) {
    const response = await fetch(app.base + '/api/requests?history=' + value);
    assert.equal(response.status, 400);
  }
});
