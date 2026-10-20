const paths = {
  logo: "<path d=\"M4 21V9C4 4.8 7.1 2 12 2s8 2.8 8 7v12h-4.6V9.4C15.4 7.4 14.2 6 12 6S8.6 7.4 8.6 9.4V21Z\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"23\" cy=\"3\" r=\"2\" fill=\"currentColor\" stroke=\"none\"/>",
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
  filter: '<path d="M4 5h16M7 12h10M10 19h4"/>',
  work: '<path d="M3 5h18v4a3 3 0 0 0 0 6v4H3v-4a3 3 0 0 0 0-6ZM15 5v2m0 4v2m0 4v2"/>',
  refresh: '<path d="M20 10a8 8 0 1 0-1.6 7M20 4v6h-6"/>',
  settings:
    '<path d="m9 3-1 3-3 1-2 3 2 2v3l3 2 1 3h5l1-3 3-2v-3l2-2-2-3-3-1-1-3z"/><circle cx="11.5" cy="11.5" r="3"/>',
  accounts:
    '<circle cx="9" cy="8" r="4"/><path d="M2 21v-3a7 7 0 0 1 14 0v3M19 8v8M15 12h8"/>',
  check: '<path d="m5 12 4 4L20 5"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  search: '<circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  globe:
    '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a18 18 0 0 0 0 18 18 18 0 0 0 0-18"/>',
  arrow: '<path d="M7 17 17 7M7 7h10v10"/>',
};
export function icon(name, className = "") {
  return `<svg class="icon ${className}" viewBox="${name === "logo" ? "0 0 26 24" : "0 0 24 24"}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.bell}</svg>`;
}
