import test from 'node:test'
import assert from 'node:assert/strict'
import { createAutoSleep } from './autoSleep.js'

const minute = 60000

function clock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1 })
  return t.mock.timers
}

test('only connected panels time out and each activity extends one panel', t => {
  const time = clock(t)
  const expired = []
  const a = createAutoSleep(n => expired.push(['a', n]))
  const b = createAutoSleep(n => expired.push(['b', n]))
  a.configure(1)
  b.configure(1)
  time.tick(minute)
  a.connected()
  b.connected()
  time.tick(30000)
  a.activity()
  b.connected()
  time.tick(30000)
  assert.deepEqual(expired, [['b', 1]])
  time.tick(30000)
  assert.deepEqual(expired, [['b', 1], ['a', 1]])
  a.activity()
  time.tick(minute)
  assert.equal(expired.length, 2)
  a.connected()
  time.tick(minute)
  assert.equal(expired.length, 3)
})

test('disabled, updated and cancelled deadlines', t => {
  const time = clock(t)
  const expired = []
  const idle = createAutoSleep(n => expired.push(n))
  idle.connected()
  time.tick(10 * minute)
  idle.activity()
  idle.configure(2)
  time.tick(minute)
  idle.configure(0)
  time.tick(minute)
  idle.configure(3)
  assert.deepEqual(expired, [])
  idle.configure(1)
  assert.deepEqual(expired, [1])
  idle.connected()
  idle.stop()
  time.tick(2 * minute)
  assert.deepEqual(expired, [1])
})

test('a suspended tab checks elapsed wall time before accepting input', t => {
  const time = clock(t)
  let count = 0
  const idle = createAutoSleep(() => count++)
  idle.configure(1)
  idle.connected()
  time.setTime(2 * minute)
  idle.activity()
  assert.equal(count, 1)
  idle.connected()
  time.setTime(4 * minute)
  idle.check()
  time.tick(minute)
  assert.equal(count, 2)
})
