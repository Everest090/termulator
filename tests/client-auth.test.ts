import { expect, test } from 'bun:test'
import { resolveAuthResponse } from '../src/client/auth-response'

test('signed-out auth responses keep the available sign-in methods', () => {
  expect(
    resolveAuthResponse(200, {
      methods: { github: true, code: false },
      signedIn: false,
    }),
  ).toEqual({
    status: 'signed-out',
    methods: { github: true, code: false },
  })
  expect(
    resolveAuthResponse(200, {
      methods: { github: false, code: true },
      signedIn: false,
    }),
  ).toEqual({
    status: 'signed-out',
    methods: { github: false, code: true },
  })
  expect(
    resolveAuthResponse(200, {
      methods: { github: false, code: false },
      signedIn: false,
    }),
  ).toEqual({
    status: 'signed-out',
    methods: { github: false, code: false },
  })
})

test('signed-in auth responses include the email and local flag', () => {
  expect(
    resolveAuthResponse(200, {
      signedIn: true,
      email: 'local@dev.local',
      local: true,
    }),
  ).toEqual({ status: 'signed-in', email: 'local@dev.local', local: true })
  expect(resolveAuthResponse(200, { signedIn: true, email: 'alice@example.test' })).toEqual({
    status: 'signed-in',
    email: 'alice@example.test',
    local: false,
  })
})

test('failed or malformed auth responses are unavailable', () => {
  for (const status of [404, 500, 503]) {
    expect(
      resolveAuthResponse(status, {
        methods: { github: false, code: true },
        signedIn: false,
      }),
    ).toEqual({ status: 'unavailable' })
  }
  for (const body of [
    null,
    undefined,
    [],
    {},
    { signedIn: 'yes' },
    { signedIn: true },
    { signedIn: true, email: '' },
    { signedIn: false },
    { signedIn: false, methods: {} },
    { signedIn: false, methods: { github: true } },
    { signedIn: false, methods: { github: 'yes', code: false } },
    { signedIn: false, methods: { github: false, code: 'yes' } },
  ]) {
    expect(resolveAuthResponse(200, body)).toEqual({ status: 'unavailable' })
  }
})
