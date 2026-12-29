// /test/store-test.ts
// The tests for the store.

import { createHash } from 'node:crypto'
import {
	expect,
	jest,
	describe,
	it,
	beforeEach,
	afterEach,
} from '@jest/globals'
import { type Options } from 'express-rate-limit'
import MockRedisClient from 'ioredis-mock'
import DefaultExportRedisStore, {
	RedisStore,
	type RedisReply,
	type SendCommandClusterDetails,
} from '../source/index.js'

// The mock redis client to use.
const client = new MockRedisClient()

/**
 * A wrapper around the mock redis client to call the right function, as the
 * `ioredis-mock` library does not have a send-raw-command function.
 *
 * @param {string[]} ...args - The raw command to send.
 *
 * @return {RedisReply} The reply returned by Redis.
 */
const sendCommand = async (...args: string[]): Promise<RedisReply> => {
	// `SCRIPT LOAD`, called when the store is initialized. This loads the lua script
	// for incrementing a client's hit counter.
	if (args[0] === 'SCRIPT') {
		// `ioredis-mock` doesn't have a `SCRIPT LOAD` function, so we have to compute
		// the SHA manually and `EVAL` the script to get it saved.
		const shasum = createHash('sha1')
		shasum.update(args[2])
		const sha = shasum.digest('hex')

		const testArgs = args[2].includes('INCR')
			? ['__test_incr', '0', '10']
			: ['__test_get']
		await client.eval(args[2], 1, ...testArgs)

		// Return the SHA to the store.
		return sha
	}

	// `EVALSHA` executes the script that was loaded already with the given arguments
	if (args[0] === 'EVALSHA') {
		// @ts-expect-error Wrong types :/
		return client.evalsha(...args.slice(1)) as number[]
	}

	// `DECR` decrements the count for a client.
	if (args[0] === 'DECR') return client.decr(args[1])
	// `DEL` resets the count for a client by deleting the key.
	if (args[0] === 'DEL') return client.del(args[1])

	// This should not happen
	return -99
}

describe('redis store test', () => {
	// Mock timers so we can fast forward time instead of waiting for n seconds
	beforeEach(() => {
		jest.useFakeTimers()
	})
	afterEach(async () => {
		jest.useRealTimers()
		await client.flushall()
	})

	it('supports custom prefixes', async () => {
		const store = new RedisStore({ sendCommand, prefix: 'test-' })
		await store.init({ windowMs: 10 } as Options)

		const key = 'store'

		await store.increment(key)

		// Ensure the hit count is 1, and the expiry is 10 milliseconds (value of
		// `windowMs`).
		expect(Number(await client.get('test-store'))).toEqual(1)
		expect(Number(await client.pttl('test-store'))).toEqual(10)
	})

	it('sets the value to 1 on first call to `increment`', async () => {
		const store = new RedisStore({ sendCommand })
		await store.init({ windowMs: 10 } as Options)

		const key = 'test-store'

		const { totalHits } = await store.increment(key) // => 1

		// Ensure the hit count is 1, and the expiry is 10 milliseconds (value of
		// `windowMs`).
		expect(totalHits).toEqual(1)
		expect(Number(await client.get('rl:test-store'))).toEqual(1)
		expect(Number(await client.pttl('rl:test-store'))).toEqual(10)
	})

	it('increments the key for the store when `increment` is called', async () => {
		const store = new RedisStore({ sendCommand })
		await store.init({ windowMs: 10 } as Options)

		const key = 'test-store'

		await store.increment(key) // => 1
		const { totalHits } = await store.increment(key) // => 2

		// Ensure the hit count is 2, and the expiry is 10 milliseconds (value of
		// `windowMs`).
		expect(totalHits).toEqual(2)
		expect(Number(await client.get('rl:test-store'))).toEqual(2)
		expect(Number(await client.pttl('rl:test-store'))).toEqual(10)
	})

	it('replays an increment after an explicit NOSCRIPT reply', async () => {
		let incrementScriptLoads = 0
		let incrementAttempts = 0
		const retryingCommand = async (...args: string[]): Promise<RedisReply> => {
			if (args[0] === 'SCRIPT') {
				if (args[2]?.includes('INCR')) incrementScriptLoads += 1
				return `sha-${incrementScriptLoads}`
			}

			if (args[0] === 'EVALSHA') {
				incrementAttempts += 1
				if (incrementAttempts === 1)
					throw new Error('NOSCRIPT No matching script. Please use EVAL.')
				return [1, 10]
			}

			return -99
		}

		const store = new RedisStore({ sendCommand: retryingCommand })
		await store.init({ windowMs: 10 } as Options)

		await expect(store.increment('test-store')).resolves.toMatchObject({
			totalHits: 1,
		})
		expect(incrementAttempts).toEqual(2)
		expect(incrementScriptLoads).toEqual(2)
	})

	it.each([
		['timeout after commit', new Error('command timed out after 200ms')],
		['connection refusal', new Error('connect ECONNREFUSED 127.0.0.1:6379')],
		['malformed reply', new TypeError('unexpected reply from redis client')],
		['command deadline', new Error('command deadline exceeded')],
	])('does not replay an increment after %s', async (_name, failure) => {
		let committedHits = 0
		let incrementAttempts = 0
		const indeterminateCommand = async (
			...args: string[]
		): Promise<RedisReply> => {
			if (args[0] === 'SCRIPT') return 'sha-1'

			if (args[0] === 'EVALSHA') {
				incrementAttempts += 1
				committedHits += 1
				throw failure
			}

			return -99
		}

		const store = new RedisStore({ sendCommand: indeterminateCommand })
		await store.init({ windowMs: 10 } as Options)

		await expect(store.increment('test-store')).rejects.toBe(failure)
		expect(incrementAttempts).toEqual(1)
		expect(committedHits).toEqual(1)
	})

	it('recovers after redis was unreachable during `init`', async () => {
		// Simulate a client that is offline when the store is initialized, and
		// comes back online afterwards.
		let online = false
		const flakyCommand = async (...args: string[]): Promise<RedisReply> => {
			if (!online) throw new Error('The client is offline')
			return sendCommand(...args)
		}

		const store = new RedisStore({ sendCommand: flakyCommand })
		await expect(store.init({ windowMs: 10 } as Options)).rejects.toThrow(
			'The client is offline',
		)

		online = true

		await expect(store.increment('test-store')).resolves.toMatchObject({
			totalHits: 1,
		})
		await expect(store.get('test-store')).resolves.toMatchObject({
			totalHits: 1,
		})
		expect(Number(await client.get('rl:test-store'))).toEqual(1)
	})

	it('decrements the key for the store when `decrement` is called', async () => {
		const store = new RedisStore({ sendCommand })
		await store.init({ windowMs: 10 } as Options)

		const key = 'test-store'

		await store.increment(key) // => 1
		await store.increment(key) // => 2
		await store.decrement(key) // => 1
		const { totalHits } = await store.increment(key) // => 2

		// Ensure the hit count is 2, and the expiry is 10 milliseconds (value of
		// `windowMs`).
		expect(totalHits).toEqual(2)
		expect(Number(await client.get('rl:test-store'))).toEqual(2)
		expect(Number(await client.pttl('rl:test-store'))).toEqual(10)
	})

	it('resets the count for a key in the store when `resetKey` is called', async () => {
		const store = new RedisStore({ sendCommand })
		await store.init({ windowMs: 10 } as Options)

		const key = 'test-store'

		await store.increment(key) // => 1
		await store.increment(key) // => 2
		await store.resetKey(key) // => undefined

		const { totalHits } = await store.increment(key) // => 1

		// Ensure the hit count is 1, and the expiry is 10 milliseconds (value of
		// `windowMs`).
		expect(totalHits).toEqual(1)
		expect(Number(await client.get('rl:test-store'))).toEqual(1)
		expect(Number(await client.pttl('rl:test-store'))).toEqual(10)
	})

	it('fetches the count for a key in the store when `getKey` is called', async () => {
		const store = new RedisStore({ sendCommand })
		await store.init({ windowMs: 10 } as Options)

		const key = 'test-store'

		await store.increment(key) // => 1
		await store.increment(key) // => 2
		const info = await store.get(key)

		// Ensure the hit count is 1, and that `resetTime` is a date.
		expect(info).toMatchObject({
			totalHits: 2,
			resetTime: expect.any(Date),
		})
	})

	it('resets the count for all the keys in the store when the timeout is reached', async () => {
		const store = new RedisStore({ sendCommand })
		await store.init({ windowMs: 50 } as Options)

		const keyOne = 'test-store-one'
		const keyTwo = 'test-store-two'

		await store.increment(keyOne)
		await store.increment(keyTwo)

		jest.advanceTimersByTime(60)

		// Ensure that the keys have been deleted
		expect(await client.get('rl:test-store-one')).toEqual(null)
		expect(await client.get('rl:test-store-two')).toEqual(null)
	})

	it('starts new window with count 1 when TTL expired (race fix)', async () => {
		const store = new RedisStore({ sendCommand })
		const windowMs = 50
		await store.init({ windowMs } as Options)

		const key = 'test-expired-window'

		// First hit in first window
		const first = await store.increment(key)
		expect(first.totalHits).toEqual(1)
		expect(Number(await client.pttl(`rl:${key}`))).toEqual(windowMs)

		// Advance beyond expiry so Redis reports expired (-2)
		jest.advanceTimersByTime(windowMs + 1)

		// Next increment should start a fresh window with count=1 and TTL reset
		const afterExpiry = await store.increment(key)
		expect(afterExpiry.totalHits).toEqual(1)
		expect(Number(await client.get(`rl:${key}`))).toEqual(1)
		expect(Number(await client.pttl(`rl:${key}`))).toEqual(windowMs)
	})

	it.skip('do not reset the expiration when the ttl is very close to 0', async () => {
		const store = new RedisStore({ sendCommand })
		const windowMs = 60
		await store.init({ windowMs } as Options)

		const key = 'test-store'
		await store.increment(key)

		// FIXME: This makes the mock client return ttl = 1, not 0. So does setting
		// the ttl via client.pexpire to 1. Setting the ttl to 0 makes it expire
		// instantly, so the ttl returned is -2. If you can figure out a way to
		// consistently reproduce the close-to-0 behaviour with the mock client,
		// replace the advanceTimersByTime call with it.
		jest.advanceTimersByTime(59)
		await store.increment(key)

		// Ensure the hit count is 2, and the expiry is not reset
		expect(Number(await client.pttl('rl:test-store'))).not.toEqual(windowMs)
		expect(Number(await client.pttl('rl:test-store'))).toBeLessThanOrEqual(0)
		expect(Number(await client.get('rl:test-store'))).toEqual(2)
	})

	it('default export works', async () => {
		const store = new DefaultExportRedisStore({ sendCommand })
		await store.init({ windowMs: 10 } as Options)

		const key = 'test-store'

		const { totalHits } = await store.increment(key) // => 1

		// Ensure the hit count is 1, and the expiry is 10 milliseconds (value of
		// `windowMs`).
		expect(totalHits).toEqual(1)
		expect(Number(await client.get('rl:test-store'))).toEqual(1)
		expect(Number(await client.pttl('rl:test-store'))).toEqual(10)
	})

	it('unit: when PTTL==0 but key exists, script starts new window with 1', async () => {
		// In-memory fake Redis state for a single key
		const state: { value: number; ttl: number } = { value: 0, ttl: -2 }
		let loadedIncrementScript = ''

		// Stub that simulates Redis primitives and applies logic depending on script order
		const sendCommandStub = async (...args: string[]): Promise<RedisReply> => {
			const [command, ...rest] = args
			if (command === 'SCRIPT' && rest[0] === 'LOAD') {
				const scriptBody = rest[1]
				if (scriptBody.includes('INCR')) loadedIncrementScript = scriptBody
				// Return a fake sha
				return 'sha-' + (scriptBody.includes('INCR') ? 'incr' : 'get')
			}

			if (command === 'EVALSHA') {
				const sha = rest[0]
				const numberKeys = rest[1]
				const key = rest[2]
				const resetOnChange = rest[3] === '1'
				const windowMs = Number(rest[4])
				if (sha.endsWith('incr') && numberKeys === '1' && key) {
					// Determine algorithm: does the script read PTTL before INCR?
					const pttlIndex = loadedIncrementScript.indexOf('PTTL')
					const incrIndex = loadedIncrementScript.indexOf('INCR')

					let totalHits = 0
					let { ttl } = state

					if (pttlIndex > -1 && incrIndex > -1 && pttlIndex < incrIndex) {
						// NEW script: check ttl first
						if (ttl <= 0) {
							state.value = 1
							state.ttl = windowMs
							totalHits = 1
							ttl = windowMs
						} else {
							state.value += 1
							totalHits = state.value
							if (resetOnChange) state.ttl = windowMs
							ttl = state.ttl
						}
					} else {
						// OLD script: INCR first, then PTTL; only resets when ttl<0
						state.value += 1
						totalHits = state.value
						// Read pttl after incr; here ttl is 0 (exists but expired)
						if (ttl < 0 || resetOnChange) {
							state.ttl = windowMs
							ttl = windowMs
						} else {
							// Ttl == 0 branch
							ttl = 0
						}
					}

					return [totalHits as unknown as number, ttl as unknown as number]
				}
			}

			// Fallback for get script
			if (command === 'EVALSHA' && args[0].endsWith('get')) {
				return [
					state.value as unknown as number,
					state.ttl as unknown as number,
				]
			}

			return -99
		}

		const store = new RedisStore({ sendCommand: sendCommandStub })
		await store.init({ windowMs: 60 } as Options)

		const key = 'pttl-zero-exists'

		// First increment to create key with value=1 and ttl=60
		await store.increment(key)
		state.value = 1
		state.ttl = 0 // Simulate edge: key still exists but PTTL==0 exactly

		const result = await store.increment(key)

		// With NEW script we expect a fresh window: hits=1 and ttl reset
		expect(result.totalHits).toEqual(1)
	})

	it('should bind sendCommand to this', async () => {
		// A custom sendCommand that verifies `this` is bound to the RedisStore instance
		const customSendCommand = async function (
			this: CustomRedisStore,
			...args: string[]
		) {
			if (!(this instanceof CustomRedisStore)) {
				throw new TypeError('this is not bound to RedisStore instance')
			}

			// Throw an error on DECR to test disableDecrement provided by the store
			if (args[0] === 'DECR' && this.disableDecrement) {
				throw new Error('Decrement not supported in this test')
			}

			return sendCommand(...args)
		}

		class CustomRedisStore extends RedisStore {
			constructor() {
				super({
					sendCommand: customSendCommand,
				})
			}

			public get disableDecrement() {
				return true
			}
		}
		const store = new CustomRedisStore()
		await store.init({ windowMs: 60 } as Options)
		const key = 'test-store'
		const { totalHits } = await store.increment(key)
		await expect(store.decrement(key)).rejects.toThrow(
			'Decrement not supported in this test',
		)
		expect(totalHits).toEqual(1)
	})

	it('should bind sendCommandCluster to this', async () => {
		// A custom sendCommand that verifies `this` is bound to the RedisStore instance
		const customSendCommandCluster = async function (
			this: RedisStore,
			commandDetails: SendCommandClusterDetails,
		) {
			if (!(this instanceof RedisStore)) {
				throw new TypeError('this is not bound to RedisStore instance')
			}

			return sendCommand(...commandDetails.command)
		}

		const store = new RedisStore({
			sendCommandCluster: customSendCommandCluster,
		})
		await store.init({ windowMs: 60 } as Options)
		const key = 'test-store'
		const { totalHits } = await store.increment(key)
		expect(totalHits).toEqual(1)
	})

	it('replays a `get` after an explicit NOSCRIPT reply', async () => {
		let scriptLoads = 0
		let evalShaAttempts = 0
		const evalShaShas: string[] = []
		const stubSendCommand = async (...args: string[]) => {
			if (args[0] === 'SCRIPT') {
				scriptLoads++
				return `sha-${scriptLoads}`
			}

			if (args[0] === 'EVALSHA') {
				evalShaAttempts++
				evalShaShas.push(args[1])
				if (evalShaAttempts === 1) {
					throw new Error('NOSCRIPT No matching script. Please use EVAL.')
				}

				return [3, 5000]
			}

			throw new Error(`unexpected command: ${args[0]}`)
		}

		const store = new RedisStore({ sendCommand: stubSendCommand })
		await store.init({ windowMs: 10 } as Options)

		const result = await store.get('test-store')
		expect(result?.totalHits).toEqual(3)
		// Two script loads during init, one reload after the NOSCRIPT reply
		expect(scriptLoads).toEqual(3)
		expect(evalShaAttempts).toEqual(2)
		// The replay uses the SHA returned by the reload
		expect(evalShaShas[1]).toEqual('sha-3')
	})

	it('reports zero hits when the script reply has no count', async () => {
		const stubSendCommand = async (...args: string[]) => {
			if (args[0] === 'SCRIPT') return 'sha'
			if (args[0] === 'EVALSHA') return [false, 0]
			throw new Error(`unexpected command: ${args[0]}`)
		}

		const store = new RedisStore({ sendCommand: stubSendCommand })
		await store.init({ windowMs: 10 } as Options)

		const result = await store.get('missing-key')
		expect(result?.totalHits).toEqual(0)
	})
})
