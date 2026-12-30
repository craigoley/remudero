import isIgnored from '@commitlint/is-ignored';

const wipWord = /(?<![\p{L}\p{M}\p{N}\p{Pc}])wip(?![\p{L}\p{M}\p{N}\p{Pc}])/iu;

function marksWip({ type, scope, subject }) {
  return type?.toLowerCase() === 'wip' || scope?.toLowerCase() === 'wip' || wipWord.test(subject ?? '');
}

// Commitlint checks default ignores before rules, including for conventional release headers.
function ignoreNonWipMessage(message) {
  if (!isIgnored(message)) return false;
  const title = message.split(/\r?\n/, 1)[0];
  const header = /^(?<type>\w*)(?:\((?<scope>.*)\))?!?: (?<subject>.*)$/.exec(title);
  return !header || !marksWip(header.groups);
}

// The required commitlint job in pr-title-lint.yml feeds this config the live PR title.
export default {
  extends: ['@commitlint/config-conventional'],
  defaultIgnores: false,
  ignores: [ignoreNonWipMessage],
  plugins: [{
    rules: {
      'no-wip': (header) => [!marksWip(header), 'retitle the PR for what it completes'],
    },
  }],
  rules: { 'no-wip': [2, 'always'] },
};
