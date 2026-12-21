import { describe, expect, it } from 'vitest'
import {
  byteaToHex,
  hexesToTextArray,
  hexToBytea,
  lockingBytecodePrefix
} from '../src/bytea.js'

describe('bytea helpers', () => {
  it('adds \\x once in hexToBytea', () => {
    expect(hexToBytea('deadbeef')).toEqual('\\xdeadbeef')
    expect(hexToBytea('\\xdeadbeef')).toEqual('\\xdeadbeef')
  })

  it('strips \\x once in byteaToHex', () => {
    expect(byteaToHex('\\xdeadbeef')).toEqual('deadbeef')
    expect(byteaToHex('deadbeef')).toEqual('deadbeef')
  })

  it('formats Postgres text arrays without bytea prefixes', () => {
    expect(hexesToTextArray(['\\xabcd', '1234'])).toEqual('{abcd,1234}')
    expect(hexesToTextArray([])).toEqual('{}')
  })

  it('truncates P2SH32 locking bytecodes to the 25-byte search_output prefix', () => {
    const p2pkh = '76a9143fe055ae1ea27a26fa9eb52beeea22b50b68628a88ac' // 25 bytes
    const p2sh32 = 'aa20000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f87' // 35 bytes

    expect(lockingBytecodePrefix(p2pkh)).toEqual(p2pkh)
    expect(lockingBytecodePrefix(p2sh32)).toEqual(p2sh32.slice(0, 50))
    expect(lockingBytecodePrefix(`\\x${p2sh32}`)).toEqual(p2sh32.slice(0, 50))
  })
})
