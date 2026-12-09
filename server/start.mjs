import { createServers } from './server.mjs';

const publicPort = Number(process.env.PUBLIC_PORT || 8080);
const internalPort = Number(process.env.INTERNAL_PORT || 8090);
const mount = process.env.MOUNT_PREFIX || '/shuttle';

const { pub, intl } = createServers({ publicPort, internalPort, mount });
pub.listen(publicPort, () => {
  console.log(`public listening on http://127.0.0.1:${publicPort}  (root and ${mount}/)`);
});
intl.listen(internalPort, () => {
  console.log(`internal listening on http://127.0.0.1:${internalPort}/ops/`);
});
