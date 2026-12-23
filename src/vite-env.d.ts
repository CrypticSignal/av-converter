/// <reference types="vite/client" />

declare module 'libheif-js/libheif-wasm/libheif-bundle.mjs' {
  interface HeifImage {
    get_width(): number;
    get_height(): number;
    display(imageData: ImageData, callback: (displayData: ImageData | null) => void): void;
    free?(): void;
  }
  interface LibHeifModule {
    HeifDecoder: new () => { decode(data: Uint8Array): HeifImage[] };
  }
  const libheifFactory: (() => LibHeifModule | Promise<LibHeifModule>) | LibHeifModule;
  export default libheifFactory;
}