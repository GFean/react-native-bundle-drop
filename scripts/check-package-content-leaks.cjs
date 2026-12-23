const fs = require('node:fs');
const path = require('node:path');

const blockedContentPatterns = [
  { label: 'nonproduction Bundle Drop hostname', pattern: /\b(?:[a-z0-9-]+[.-])?(?:stag(?:e|ing)?|preview|develop)(?:[.-][a-z0-9-]+)*\.bundledrop\.app\b/i },
  { label: 'Bundle Drop infrastructure preview', pattern: /\bbundle-drop-(?:[a-z0-9-]+\.)+(?:pages|workers)\.dev\b/i },
  { label: 'macOS absolute user path', pattern: /\/Users\/[^/\s]+\// },
  { label: 'Linux absolute home path', pattern: /\/home\/[^/\s]+\// },
  { label: 'Windows absolute user path', pattern: /[A-Z]:\\Users\\[^\\\s]+\\/i },
  { label: 'private key', pattern: /-----BEGIN (?:EC |OPENSSH |RSA )?PRIVATE KEY-----/ },
  { label: 'npm authentication token', pattern: /(?:npm_[A-Za-z0-9]{20,}|_authToken\s*=)/ },
  { label: 'GitHub authentication token', pattern: /gh[pousr]_[A-Za-z0-9]{20,}/ },
  { label: 'AWS access key', pattern: /AKIA[0-9A-Z]{16}/ },
  { label: 'Google API key', pattern: /AIza[0-9A-Za-z_-]{35}/ },
  { label: 'restricted npm access', pattern: /(?:access["']?\s*:\s*["']restricted|--access[= ]restricted)/i },
  { label: 'internal harness reference', pattern: /(?:\.harness\/|scripts\/harness\/|harness:)/i },
  { label: 'internal certification reference', pattern: /(?:EXPO_PRELAUNCH|live-backend-smoke|install-restricted-package|prepare-eas-certification|build-and-publish|yalc publish)/i },
  { label: 'legacy CLI marketing line', pattern: /A blazing-fast OTA delivery system for React Native by GFean\./i },
];

function findPackageContentLeaks(root, files) {
  const leaks = [];
  for (const file of files) {
    const contents = fs.readFileSync(path.join(root, file));
    const text = contents.includes(0) ? '' : contents.toString('utf8');
    for (const { label, pattern } of blockedContentPatterns) {
      if (pattern.test(file) || pattern.test(text)) {
        leaks.push(`${file}: ${label}`);
      }
    }
  }
  return leaks;
}

module.exports = { findPackageContentLeaks };
