import type { Config } from "tailwindcss";

export default {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        ink: {
          950: "#0a0d14",
          900: "#0f131c",
          800: "#161b27",
          700: "#222938",
          600: "#323a4d",
          400: "#8a93a8",
          200: "#c9cfdb",
        },
        aegis: { 400: "#5eead4", 500: "#2dd4bf", 600: "#14b8a6" },
      },
      fontFamily: { mono: ["ui-monospace", "SFMono-Regular", "Menlo", "monospace"] },
    },
  },
  plugins: [],
} satisfies Config;
