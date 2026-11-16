/**
 * The client's name and version, as the tarball the control plane serves declares them (`package.json`), and as
 * each upload reports (`meta.clientVersion`). The tarball's URL names its content hash, so a change needs no bump
 * to reach developers; bump this when what an upload carries changes. It starts above plugin-setup's (0.2.0, which
 * reports 0.1.0), the client this one was taken from, so the server can tell the two apart.
 */
export const CLIENT_NAME = 'tuneloop-import'
export const CLIENT_VERSION = '0.4.0'
