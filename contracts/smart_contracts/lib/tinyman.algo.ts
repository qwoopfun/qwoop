import { Account, Bytes, op } from '@algorandfoundation/algorand-typescript'
import type { uint64 } from '@algorandfoundation/algorand-typescript'

/**
 * Tinyman v2 pool logicsig template (tinyman-py-sdk v2/constants.py POOL_LOGICSIG_TEMPLATE, the same
 * bytes as contracts/pool_template.tl): the validator app id goes at offset 3, asset_1_id at 11,
 * asset_2_id at 19. The pool address is sha512_256("Program" || program), as Tinyman's bootstrap checks.
 */
const TINYMAN_POOL_TEMPLATE = '06801800000000000000000000000000000000000000000000000081005b3500340031181244311981011244810143'

/** The one Tinyman v2 pool of (asset, ALGO), computed the way Tinyman's bootstrap checks it. */
export function tinymanPoolAddress(tinymanApp: uint64, assetId: uint64): Account {
  let program = Bytes.fromHex(TINYMAN_POOL_TEMPLATE)
  program = op.replace(program, 3, op.itob(tinymanApp))
  program = op.replace(program, 11, op.itob(assetId))
  program = op.replace(program, 19, op.itob(0))
  return Account(op.sha512_256(Bytes('Program').concat(program)))
}
