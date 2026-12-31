import isIgnored from '@commitlint/is-ignored';

const wipWord = /(?<![\p{L}\p{M}\p{N}\p{Pc}])wip(?![\p{L}\p{M}\p{N}\p{Pc}])/iu;

function marksWip({ type, scope, subject }) {
  return type?.toLowerCase() === 'wip' || scope?.toLowerCase() === 'wip' || wipWord.test(subject ?? '');
}

// The built-in release ignore also matches version headers with no space after the colon.
function marksWipInHeader(header) {
  const match = /^(?<type>\w*)(?:\((?<scope>.*)\))?!?:[ \t]*(?<subject>.*)$/.exec(header ?? '');
  return Boolean(match && marksWip(match.groups));
}

// The required commitlint job in pr-title-lint.yml feeds this config the live PR title.
export default {
  extends: ['@commitlint/config-conventional'],
  defaultIgnores: false,
  ignores: [(message) => isIgnored(message) && !marksWipInHeader(message.split(/\r?\n/, 1)[0])],
  plugins: [{
    rules: {
      'no-wip': (parsed) => {
        const wip = parsed.type == null ? marksWipInHeader(parsed.header) : marksWip(parsed);
        return [!wip, 'retitle the PR for what it completes'];
      },
    },
  }],
  rules: { 'no-wip': [2, 'always'] },
};
