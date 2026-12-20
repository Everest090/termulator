import { expect, test } from 'bun:test'
import { resolveAuthResponse } from '../src/client/auth-response'

test('signed-out auth responses keep the configured sign-in methods', () => {
  expect(
    resolveAuthResponse(200, {
      configured: true,
      methods: { github: true, code: false },
      signedIn: false,
    }),
  ).toEqual({
    status: 'signed-out',
    configured: true,
    methods: { github: true, code: false },
  })
  expect(resolveAuthResponse(200, { signedIn: false })).toEqual({
    status: 'signed-out',
    configured: true,
    methods: { github: false, code: true },
  })
  expect(resolveAuthResponse(200, { configured: false, signedIn: false })).toEqual({
    status: 'signed-out',
    configured: false,
    methods: { github: false, code: true },
  })
})

test('signed-in auth responses include the email and local flag', () => {
  expect(
    resolveAuthResponse(200, {
      configured: false,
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
    expect(resolveAuthResponse(status, { signedIn: false })).toEqual({ status: 'unavailable' })
  }
  for (const body of [
    null,
    undefined,
    [],
    {},
    { signedIn: 'yes' },
    { signedIn: true },
    { signedIn: true, email: '' },
  ]) {
    expect(resolveAuthResponse(200, body)).toEqual({ status: 'unavailable' })
  }
})
