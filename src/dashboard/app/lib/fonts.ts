import geistMonoLatinExt from "../../../../node_modules/@fontsource-variable/geist-mono/files/geist-mono-latin-ext-wght-normal.woff2";
import geistMonoLatin from "../../../../node_modules/@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2";
import interLatinExt from "../../../../node_modules/@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2";
import interLatin from "../../../../node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2";

/** Fontsource's exact subset ranges: without them the latin-ext face would shadow latin for plain ASCII. */
const LATIN = "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD";
const LATIN_EXT = "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF";

const FACES = [
  { family: "Inter Variable", url: interLatin, range: LATIN },
  { family: "Inter Variable", url: interLatinExt, range: LATIN_EXT },
  { family: "Geist Mono Variable", url: geistMonoLatin, range: LATIN },
  { family: "Geist Mono Variable", url: geistMonoLatinExt, range: LATIN_EXT },
];

/**
 * Registers the bundled variable fonts. The build emits each .woff2 as its own hashed file next to the app
 * (Bun inlines fonts referenced from CSS), so a page downloads only the subsets its text needs, offline.
 */
export const registerFonts = (): void => {
  for (const face of FACES) {
    document.fonts.add(new FontFace(face.family, `url(${face.url}) format("woff2-variations")`, { weight: "100 900", display: "swap", unicodeRange: face.range }));
  }
};
