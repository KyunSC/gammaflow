// Keeps MyFundedPerps accounts from being closed for inactivity (lib/mfpKeepAlive.js has the rules): a trade of about $12 on
// each account that is a few days from its limit, nothing on the others.
//
//   node scripts/mfp-keepalive.mjs --live          # reads only: days left per account and what it would do
//   node scripts/mfp-keepalive.mjs --live --send   # places the trades that are due
//
// Flags: --live  allow an fp_live_ key (real challenge accounts). Without it only sandbox keys (fp_test_) work
//        --send  really trade. Without it nothing is written to MFP
// env:   MFP_API_KEY (an All Accounts key: every active account it reaches is looked after); MFP_OUT, a file for the result
//        as markdown when a trade was due or something failed. They may also stand in frontend/.env or the repo's .env: only
//        the MFP_ lines are taken, the environment wins.
//
// Can be repeated at any time. Exit code 1 when an account could not be looked after.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { createJiti } from 'jiti'

for (const file of [new URL('../.env', import.meta.url), new URL('../../.env', import.meta.url)]) {
  if (!existsSync(file)) continue
  for (const [name, value] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
    if (name.startsWith('MFP_') && process.env[name] === undefined) process.env[name] = value
  }
}

const jiti = createJiti(import.meta.url)
const { createMfp } = await jiti.import('../lib/mfpClient.js')
const { runKeepAlive } = await jiti.import('../lib/mfpKeepAlive.js')

const flag = name => process.argv.includes(`--${name}`)
const report = (head, lines) => {
  if (process.env.MFP_OUT) writeFileSync(process.env.MFP_OUT, `**MFP keep-alive${head}**\n\n\`\`\`text\n${lines.join('\n')}\n\`\`\`\n`)
}

try {
  const mfp = createMfp({ apiKey: process.env.MFP_API_KEY, allowLive: flag('live') })
  console.log(`${mfp.env === 'test' ? 'sandbox' : 'LIVE'}, ${flag('send') ? 'sending orders' : 'dry run (no --send)'}`)
  const out = await runKeepAlive({ mfp, send: flag('send'), say: line => console.log(line) })
  console.log(`done, ${out.failures} failure(s), ${mfp.getCount} GETs used`)
  if (out.failures) process.exitCode = 1
  if (!out.quiet) report(`${flag('send') ? '' : ' (dry run, nothing sent)'}${out.failures ? ': FAILED' : ''}`, [...out.results.map(r => `${r.account}: ${r.action} (${r.note})`), ...out.warning ? [out.warning] : []])
} catch (e) {
  console.log(`failed: ${e.message}`)
  process.exitCode = 1
  report(': FAILED', [e.message])
}
