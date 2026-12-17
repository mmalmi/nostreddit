import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyEmbeddedGraph } from './graph-input.mjs';

const lock = readFileSync('pnpm-lock.yaml', 'utf8');
const releases = lock.split('\nsnapshots:')[0].split('\n').filter(line => line.includes('tarball:'));
if (!releases.length || releases.some(line => !/integrity: sha512-[a-zA-Z0-9+/]{86}==/.test(line))) {
  throw new Error('Every release tarball must have a SHA-512 integrity pin');
}
const treeCore = readFileSync('vendor/hashtree-core-0.4.6.tgz');
if (createHash('sha512').update(treeCore).digest('base64') !== 'TEj6L70hZrOkymftVo08UQSd0HQHz+R7BFYel1XrL/RJTnq2hAmbRYMVSHhCzyh2HPK489hO4GlYwP7Jubqlvg==') {
  throw new Error('Unexpected Hashtree Core archive');
}
const irisNostrContentEntry = lock.split('\nsnapshots:')[0].split('\n').find(line =>
  line.includes('tarball: https://github.com/mmalmi/iris-kit/releases/download/runtime-v0.2.39/iris-nostr-content-0.2.0.tgz')
);
if (!irisNostrContentEntry?.includes('integrity: sha512-lLa+o+BXBKDzXLikMb9ROeUt0jfA46PZN3QFJzqnt0AoqPkeboutv9eQ78TQnOqSCrtnDuR0+0wo+IwgJYfQ7g==')) {
  throw new Error('Unexpected Iris Kit nostr-content release pin');
}
const irisUiEntry = lock.split('\nsnapshots:')[0].split('\n').find(line =>
  line.includes('tarball: https://github.com/mmalmi/iris-kit/releases/download/runtime-v0.2.56/iris-svelte-ui-0.3.6.tgz')
);
if (!irisUiEntry?.includes('integrity: sha512-1efbmTYJAXd/wi5XcOqoxfYE9/lIGa/hcnamrd59HYRlIGiheit2rEJPf7t5SAoZKK/jOE5WrLO0qN/6009m9g==')) {
  throw new Error('Unexpected Iris Kit UI release pin');
}
const irisIdentityEntry = lock.split('\nsnapshots:')[0].split('\n').find(line =>
  line.includes('tarball: https://github.com/mmalmi/iris-kit/releases/download/runtime-v0.2.48/iris-identity-0.6.4.tgz')
);
if (!irisIdentityEntry?.includes('integrity: sha512-t6s5MUSaxTRL+loldez19AOlDw4skZveG6269OfSwG/SDaC9gJEo2d4Q1kx0fTdrvmQquGfGHw1pddF/I11xyw==')) {
  throw new Error('Unexpected Iris Kit identity release pin');
}
const irisWalletEntry = lock.split('\nsnapshots:')[0].split('\n').find(line =>
  line.includes('tarball: https://github.com/mmalmi/iris-kit/releases/download/runtime-v0.2.48/iris-wallet-0.2.2.tgz')
);
if (!irisWalletEntry?.includes('integrity: sha512-Kqk535mV5Uo2i7qJsDpkfFvIf2Hi7bhaHEwh6jnszQmoRof0WQFMXfYrPpnTgxRIr+m8YfnCRqIRB9lz781w+w==')) {
  throw new Error('Unexpected Iris Kit wallet release pin');
}
await verifyEmbeddedGraph();
const modelInputs = {
  'search-minilm-q8.onnx': 'b190f50dd46296b9895ae8f274c3455762d08610f8788f4a9bd15019f4f7160c',
  'search-tokenizer.json': '2fc687b11de0bc1b3d8348f92e3b49ef1089a621506c7661fbf3248fcd54947e',
  'tokenizer_config.json': '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
  'search-keywords.bin': '445e2f19b506873911325f594bb620dd156ac0c7ced05e1dbfba34a7814ed866',
  'search-tag-head.json': '7abebd58ec9bf8b94322a362236ee0a983cf0dae1cf590efcea60c98777a8442',
};
for (const [name, digest] of Object.entries(modelInputs)) {
  if (createHash('sha256').update(readFileSync('src/lib/discovery/model/' + name)).digest('hex') !== digest)
    throw new Error('Unexpected discussion search input: ' + name);
}
console.log('Verified pinned release inputs, search model and social graph snapshot');
