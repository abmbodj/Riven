// Local ESLint rule: a <button> (or motion.button / Motion.button) whose only content is
// lucide-react icons must have an accessible name (aria-label, aria-labelledby or title).
// eslint-plugin-jsx-a11y cannot see inside components, so it misses icon-only buttons
// (health audit #15: the Mock Exams generate button).

const NAME_ATTRS = new Set(['aria-label', 'aria-labelledby', 'title']);

const isButton = (name) =>
  (name.type === 'JSXIdentifier' && name.name === 'button')
  || (name.type === 'JSXMemberExpression' && name.property.name === 'button');

export default {
  meta: {
    type: 'problem',
    docs: { description: 'Icon-only buttons need an accessible name' },
    schema: [],
    messages: { missing: 'Icon-only button needs aria-label (or aria-labelledby/title).' },
  },
  create(context) {
    const lucide = new Set();
    return {
      ImportDeclaration(node) {
        if (typeof node.source.value === 'string' && node.source.value.startsWith('lucide-react')) {
          for (const spec of node.specifiers) lucide.add(spec.local.name);
        }
      },
      JSXElement(node) {
        const opening = node.openingElement;
        if (!isButton(opening.name)) return;
        if (opening.attributes.some((a) => a.type === 'JSXSpreadAttribute' || NAME_ATTRS.has(a.name?.name))) return;
        const meaningful = node.children.filter((c) => !(c.type === 'JSXText' && !c.value.trim()));
        if (!meaningful.length) return; // empty buttons are jsx-a11y's job
        const iconOnly = meaningful.every((c) => c.type === 'JSXElement'
          && c.openingElement.name.type === 'JSXIdentifier'
          && lucide.has(c.openingElement.name.name));
        if (iconOnly) context.report({ node: opening, messageId: 'missing' });
      },
    };
  },
};
