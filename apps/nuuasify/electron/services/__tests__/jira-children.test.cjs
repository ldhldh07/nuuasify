const test = require('node:test');
const assert = require('node:assert/strict');
const { attachJiraChildren } = require('../jira-children.cjs');
const account = { siteHostname: 'team.atlassian.net', siteCloudId: 'cloud' };
const issues = [{ key: 'DEMO-1', hasChildren: true }, { key: 'DEMO-2', hasChildren: false }];
const row = (key, parent = 'DEMO-1') => ({ key, fields: { parent: { key: parent }, summary: 'Child', status: { name: 'Done', statusCategory: { key: 'done' } }, assignee: { displayName: 'Other', secret: 'private' } } });
test('direct children include completed and other-assignee work, dedupe and project safe fields', async () => {
  const calls = [];
  const result = await attachJiraChildren(async (_, route) => {
    const url = new URL(route, 'https://api.atlassian.com'); calls.push(url);
    assert.equal(url.searchParams.get('jql'), 'parent IN (DEMO-1) ORDER BY key ASC');
    return calls.length === 1 ? { issues: [row('DEMO-3')], nextPageToken: 'next', isLast: false }
      : { issues: [row('DEMO-3'), row('DEMO-4'), row('DEMO-5', 'OTHER-1'), row('bad/key')], isLast: true };
  }, account, issues);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].searchParams.get('nextPageToken'), 'next');
  assert.equal(result.length, 2);
  assert.equal(result[0].children.items.length, 2);
  assert.equal(result[0].children.items[0].assignee, 'Other');
  assert.equal(result[0].children.items[0].statusCategory, 'done');
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(issues[0].children, undefined);
});
test('no children avoids requests; partial results and permission failures remain explicit', async () => {
  assert.deepEqual(await attachJiraChildren(() => { throw Error('unexpected'); }, account, [issues[1]]), [issues[1]]);
  const partial = await attachJiraChildren(async (_, route) => ({ issues: [row('DEMO-3')], isLast: false, nextPageToken: route.includes('nextPageToken') ? 'end' : 'next' }), account, issues);
  assert.equal(partial[0].children.truncated, true);
  const denied = await attachJiraChildren(async () => { throw Object.assign(Error('denied'), {status:403}); }, account, issues);
  assert.equal(denied[0].children.unavailable, true);
  await assert.rejects(attachJiraChildren(async () => { throw Object.assign(Error('limited'), {status:429}); }, account, issues), error => error.status === 429);
});
