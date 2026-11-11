// The checkable topic rules from CLAUDE.md ("Choosing topics").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { topicErrors, topicWarnings, newTopicErrors } from '../core/topics.js';

test('topic shape', () => {
  for (const ok of ['networking/dns', 'project-management/scrum', 'databases/postgres/indexing']) assert.deepEqual(topicErrors(ok), [], ok);
  for (const bad of ['dns', 'Networking/DNS', 'a/b/c/d', 'tools/git_', 'tools//git', 'tools/-git', 'tools/git--x', '']) assert.ok(topicErrors(bad).length, bad);
});

test('warnings for new topics', () => {
  const existing = ['networking/dns', 'tools/git', 'project-management/scrum'];
  assert.deepEqual(topicWarnings('tools/git', existing), [], 'existing topic');
  assert.deepEqual(topicWarnings('networking/dns/dnssec', existing), [], 'child of an existing topic');
  assert.match(topicWarnings('devops/gits', existing).join(), /looks like existing tools\/git/);
  assert.match(topicWarnings('cooking/bread', existing).join(), /new area "cooking"/);
  assert.match(topicWarnings('tools/git-guide', existing).join(), /named after a source/);
  assert.match(topicWarnings('tools/pro-git', existing, ['pro-git']).join(), /named after a source/);
});

test('rules for topics Claude creates', () => {
  const existing = ['scrum'];
  assert.deepEqual(newTopicErrors('devops/docker', existing), []);
  assert.deepEqual(newTopicErrors('scrum/ceremonies', existing), [], 'an existing area is always allowed');
  assert.match(newTopicErrors('docker/setup', existing).join(), /not a standard area/);
  assert.match(newTopicErrors('docker/setup', existing).join(), /"setup" names an aspect/);
  assert.match(newTopicErrors('cloud/vm-provisioning', existing).join(), /"vm-provisioning" names an aspect/);
  assert.deepEqual(newTopicErrors('databases/postgres/indexing', existing), []);
});
