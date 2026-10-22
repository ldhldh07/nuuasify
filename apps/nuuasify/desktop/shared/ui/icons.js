const paths = {
  logo: "<path d=\"M4 21V9C4 4.8 7.1 2 12 2s8 2.8 8 7v12h-4.6V9.4C15.4 7.4 14.2 6 12 6S8.6 7.4 8.6 9.4V21Z\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"23\" cy=\"3\" r=\"2\" fill=\"currentColor\" stroke=\"none\"/>",
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
  filter: '<path d="M4 5h16M7 12h10M10 19h4"/>',
  work: '<path d="M3 5h18v4a3 3 0 0 0 0 6v4H3v-4a3 3 0 0 0 0-6ZM15 5v2m0 4v2m0 4v2"/>',
  refresh: '<path d="M20 10a8 8 0 1 0-1.6 7M20 4v6h-6"/>',
  settings: '<path d="M9.66 4.35L10.09 2.18L13.91 2.18L14.34 4.35L15.76 4.94L17.59 3.71L20.29 6.41L19.06 8.24L19.65 9.66L21.82 10.09L21.82 13.91L19.65 14.34L19.06 15.76L20.29 17.59L17.59 20.29L15.76 19.06L14.34 19.65L13.91 21.82L10.09 21.82L9.66 19.65L8.24 19.06L6.41 20.29L3.71 17.59L4.94 15.76L4.35 14.34L2.18 13.91L2.18 10.09L4.35 9.66L4.94 8.24L3.71 6.41L6.41 3.71L8.24 4.94Z"/><circle cx="12" cy="12" r="3.2"/>',
  accounts:
    '<circle cx="9" cy="8" r="4"/><path d="M2 21v-3a7 7 0 0 1 14 0v3M19 8v8M15 12h8"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/>',
  check: '<path d="m5 12 4 4L20 5"/>',
  "mark-read": '<circle cx="12" cy="12" r="9"/><path d="m8 12 2.7 2.7L16 9"/>',
  undo: '<path d="m9 5-5 5 5 5M4 10h10a5 5 0 0 1 0 10h-3"/>',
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
