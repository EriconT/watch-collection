// The colors are CSS variables, defined once for light and once for dark in index.html.
const names = ['bg', 'panel', 'raise', 'line', 'ink', 'dim', 'acc', 'onacc', 'danger'];
module.exports = {
    content: ['./index.html', './app.js'],
    darkMode: 'class',
    theme: { extend: { colors: Object.fromEntries(names.map(name => [name, `var(--${name})`])) } }
};
