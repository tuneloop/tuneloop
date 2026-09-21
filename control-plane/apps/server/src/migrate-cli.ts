/**
 * `migrate` -- the one-shot entry point in the same image as the server.
 *
 * A thin re-export so the deployment has one binary per job rather than a
 * server with a `--migrate` mode: the init container runs this, it exits, and
 * only then does the server start.
 */
import '@tuneloop/cp-store/migrate-cli'
