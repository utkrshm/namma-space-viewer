// Loading screen, after the captures.studio showcase: a dark field of faint, slowly twinkling
// dots, then a blurred dot-mosaic ("halftone") picture of the scene fading in dot by dot, and a
// thin progress bar with the percentage. No spinner and no spherical reveal (the user's request);
// when the splat is ready the screen fades out.
//
// The picture is the scene's poster (a frame of the capture). Colours are the site's own.

const FIELD_GAP = 22; // px between field dots
const CELL = 11; // px per mosaic dot

export class Loader {
  private readonly field: HTMLCanvasElement;
  private readonly preview: HTMLCanvasElement;
  private dots: { x: number; y: number; phase: number; speed: number }[] = [];
  private mosaic: { x: number; y: number; r: number; colour: string; delay: number }[] = [];
  private posterStart = 0;
  private frame = 0;
  private token = 0;

  constructor(
    private readonly root: HTMLElement,
    private readonly ui: { title: HTMLElement; fill: HTMLElement; status: HTMLElement; bar: HTMLElement },
  ) {
    this.field = root.querySelector<HTMLCanvasElement>("#loader-field")!;
    this.preview = root.querySelector<HTMLCanvasElement>("#loader-preview")!;
    new ResizeObserver(() => this.layout()).observe(root);
  }

  /** Show the loader for a scene; `posterUrl` is drawn as the dot mosaic once it arrives. */
  show(title: string, posterUrl: string): void {
    const token = ++this.token;
    this.ui.title.textContent = title;
    this.progress(0, "Fetching scene…");
    this.mosaic = [];
    this.root.classList.remove("done");
    // The floating parts (plan, cards, path bar, joystick) wait for the scene (ui.css).
    document.body.classList.add("loading");
    this.preview.classList.remove("visible");
    this.layout();
    this.start();

    const image = new Image();
    image.src = posterUrl;
    image
      .decode()
      .then(() => {
        if (token !== this.token) return;
        this.buildMosaic(image);
        this.posterStart = performance.now();
        this.preview.classList.add("visible");
      })
      .catch(() => {});
  }

  /** `share` in 0..1, or null while the scene is being prepared after the download. */
  progress(share: number | null, text?: string): void {
    this.ui.fill.classList.toggle("indeterminate", share === null);
    // Set directly, with no transition: progress comes often enough to look smooth, and a
    // transition restarted on every event never catches up with the number.
    if (share !== null) this.ui.fill.style.scale = `${Math.min(1, Math.max(0, share))} 1`;
    this.ui.bar.setAttribute("aria-valuenow", share === null ? "100" : String(Math.round(share * 100)));
    this.ui.status.textContent = text ?? (share === null ? "Preparing scene…" : `${Math.round(share * 100)}%`);
  }

  /** Fade the loading screen out; resolves when it is gone (700 ms, ui.css). */
  done(): Promise<void> {
    this.root.classList.add("done");
    document.body.classList.remove("loading");
    return new Promise((resolve) =>
      window.setTimeout(() => {
        if (this.root.classList.contains("done")) cancelAnimationFrame(this.frame);
        resolve();
      }, 700),
    );
  }

  private start(): void {
    cancelAnimationFrame(this.frame);
    const tick = (now: number) => {
      this.draw(now);
      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
  }

  private layout(): void {
    const { clientWidth: width, clientHeight: height } = this.root;
    if (!width || !height) return;
    const dpr = Math.min(window.devicePixelRatio, 2);
    for (const canvas of [this.field, this.preview]) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    // Field: a jittered grid of dots, denser in brightness towards the lower right like the reference.
    this.dots = [];
    for (let y = FIELD_GAP / 2; y < height; y += FIELD_GAP) {
      for (let x = FIELD_GAP / 2; x < width; x += FIELD_GAP) {
        if (Math.random() < 0.45) continue;
        this.dots.push({ x: x + (Math.random() - 0.5) * 6, y: y + (Math.random() - 0.5) * 6, phase: Math.random() * Math.PI * 2, speed: 0.6 + Math.random() * 1.2 });
      }
    }
  }

  /** Sample the poster on the dot grid (cover fit). */
  private buildMosaic(image: HTMLImageElement): void {
    const width = this.root.clientWidth;
    const height = this.root.clientHeight;
    const cols = Math.ceil(width / CELL);
    const rows = Math.ceil(height / CELL);
    const sample = document.createElement("canvas");
    sample.width = cols;
    sample.height = rows;
    const context = sample.getContext("2d", { willReadFrequently: true })!;
    const scale = Math.max(cols / image.naturalWidth, rows / image.naturalHeight);
    const w = image.naturalWidth * scale;
    const h = image.naturalHeight * scale;
    context.drawImage(image, (cols - w) / 2, (rows - h) / 2, w, h);
    const pixels = context.getImageData(0, 0, cols, rows).data;

    this.mosaic = [];
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const i = (row * cols + col) * 4;
        const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
        const light = (0.3 * r + 0.59 * g + 0.11 * b) / 255;
        this.mosaic.push({
          x: (col + 0.5) * CELL,
          y: (row + 0.5) * CELL,
          r: CELL * (0.32 + 0.16 * light),
          colour: `rgb(${r},${g},${b})`,
          // Dots appear in a soft sweep from the centre outwards, with some noise.
          delay: Math.hypot(col / cols - 0.5, row / rows - 0.5) * 900 + Math.random() * 350,
        });
      }
    }
  }

  private draw(now: number): void {
    const dpr = this.field.width / Math.max(this.root.clientWidth, 1);
    const field = this.field.getContext("2d")!;
    field.setTransform(dpr, 0, 0, dpr, 0, 0);
    field.clearRect(0, 0, this.field.width, this.field.height);
    const width = this.root.clientWidth;
    const height = this.root.clientHeight;
    for (const dot of this.dots) {
      const twinkle = 0.5 + 0.5 * Math.sin(now / 1000 * dot.speed + dot.phase);
      const bias = 0.35 + 0.65 * ((dot.x / width) * 0.6 + (dot.y / height) * 0.4);
      field.fillStyle = `rgba(233, 235, 238, ${(0.04 + 0.16 * twinkle * bias).toFixed(3)})`;
      field.beginPath();
      field.arc(dot.x, dot.y, 1.1, 0, Math.PI * 2);
      field.fill();
    }

    if (!this.mosaic.length) return;
    const preview = this.preview.getContext("2d")!;
    preview.setTransform(dpr, 0, 0, dpr, 0, 0);
    const elapsed = now - this.posterStart;
    if (elapsed > 1800) return; // fully drawn; nothing changes any more
    preview.clearRect(0, 0, this.preview.width, this.preview.height);
    for (const dot of this.mosaic) {
      const share = Math.min(Math.max((elapsed - dot.delay) / 400, 0), 1);
      if (share <= 0) continue;
      preview.globalAlpha = share;
      preview.fillStyle = dot.colour;
      preview.beginPath();
      preview.arc(dot.x, dot.y, dot.r * (0.6 + 0.4 * share), 0, Math.PI * 2);
      preview.fill();
    }
    preview.globalAlpha = 1;
  }
}
