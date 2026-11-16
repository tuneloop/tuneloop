/** The tarball's executable: `cli.ts`'s `main`, run. */
import { main } from './cli'
import { CLIENT_NAME } from './version'

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((err) => {
    process.stderr.write(`${CLIENT_NAME}: ${(err as Error).message}\n`)
    process.exitCode = 1
  })
