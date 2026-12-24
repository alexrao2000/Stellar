/* The viewport samples one world-space sky. Bands only clip it, so scrolling,
   changing the schedule and booking a slot never restart or stretch the sky. */
const skies = {
  sun: ['fair', '#375d85'], partly: ['fair', '#3f5674'], cloud: ['storm', '#3a495c'],
  rain: ['storm', '#183c54'], rainLikely: ['storm', '#2b4863'], storm: ['storm', '#302d52'],
  snow: ['storm', '#41566c'], night: ['sky', '#101733'],
};
const images = new Map();
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const random = n => Math.abs(Math.sin(n * 78.233 + 13.61) * 43758.5453) % 1;

export function calendarSky(scroll, grid, active) {
  const canvas = document.createElement('canvas');
  const layer = document.createElement('div');
  layer.className = 'cal-sky';
  layer.setAttribute('aria-hidden', 'true');
  layer.append(canvas);
  scroll.prepend(layer);
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) return () => {};
  let bands = [], frame = 0, previous = 0, visible = true, elapsed = 0;
  let width = 0, height = 0, scale = 1;

  function load(name) {
    if (images.has(name)) return;
    const image = new Image();
    image.onload = wake;
    image.src = '/app-assets/weather-' + name + '.jpg?v=1';
    images.set(name, image);
  }

  function measure() {
    width = scroll.clientWidth;
    height = scroll.clientHeight;
    canvas.style.height = height + 'px';
    scale = Math.min(devicePixelRatio || 1, 1.5);
    const w = Math.round(width * scale), h = Math.round(height * scale);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const bounds = grid.getBoundingClientRect();
    bands = [...grid.querySelectorAll('.cal-weather-band')].map(node => {
      const box = node.getBoundingClientRect();
      return { kind: node.dataset.weather, left: box.left - bounds.left, top: box.top - bounds.top,
        width: box.width, height: box.height };
    }).filter(band => band.width > 0 && band.height > 0);
    for (const band of bands) load(skies[band.kind][0]);
    layer.hidden = !bands.length;
    wake();
  }

  function texture(kind, seconds, offset) {
    const [name, base] = skies[kind];
    const image = images.get(name);
    ctx.fillStyle = base;
    ctx.fillRect(0, offset, width, height);
    if (image?.naturalWidth) {
      const size = Math.max((width + 180) / image.naturalWidth, (grid.clientHeight + 100) / image.naturalHeight);
      const w = image.naturalWidth * size, h = image.naturalHeight * size;
      const dx = Math.sin(seconds / 38) * 84, dy = Math.sin(seconds / 50) * 42;
      ctx.globalAlpha = kind === 'night' ? .58 : kind === 'sun' ? .85 : .7;
      ctx.drawImage(image, (width - w) / 2 + dx, (grid.clientHeight - h) / 2 + dy, w, h);
      ctx.globalAlpha = 1;
    }
    if (kind === 'sun' || kind === 'partly') {
      const x = width * .74 + Math.sin(seconds / 25) * 55;
      const glow = ctx.createRadialGradient(x, 460, 0, x, 460, 580);
      glow.addColorStop(0, kind === 'sun' ? '#ffda8baa' : '#ffe3b752');
      glow.addColorStop(1, '#fff4bd00');
      ctx.fillStyle = glow;
      ctx.fillRect(0, offset, width, height);
    }
  }

  function particles(kind, seconds, offset) {
    const snow = kind === 'snow', stars = kind === 'night';
    if (!snow && !stars && kind !== 'rain' && kind !== 'storm') return;
    const period = grid.clientHeight + 60;
    const count = Math.ceil(width * period / (stars ? 2200 : snow ? 4600 : 3100));
    for (let i = 0; i < count; i++) {
      const speed = snow ? 17 + random(i + 24) * 9 : 115 + random(i + 60) * 42;
      const y = (random(i + 7) * period + (stars ? 0 : seconds * speed)) % period - 30;
      if (y < offset - 24 || y > offset + height + 24) continue;
      const x = (random(i + 42) * width + (snow ? 14 * Math.sin(y / 42 + i) : stars ? 0 : y * .16)) % width;
      const opacity = stars ? .35 + .29 * Math.sin(seconds * 1.3 + i) : .18 + random(i + 2) * .13;
      ctx.fillStyle = 'rgba(230,244,255,' + opacity + ')';
      if (snow || stars) {
        const radius = .6 + random(i + 18) * (snow ? 1 : .42);
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(-.16);
        ctx.fillRect(0, 0, 1, 7 + random(i + 9) * 8);
        ctx.restore();
      }
    }
  }

  function paint() {
    const offset = scroll.scrollTop;
    ctx.setTransform(scale, 0, 0, scale, 0, -offset * scale);
    ctx.clearRect(0, offset, width, height);
    const clips = new Map();
    for (const band of bands) {
      if (band.top + band.height <= offset || band.top >= offset + height) continue;
      if (!clips.has(band.kind)) clips.set(band.kind, new Path2D());
      clips.get(band.kind).rect(band.left, band.top, band.width, band.height);
    }
    for (const [kind, clip] of clips) {
      ctx.save();
      ctx.clip(clip);
      texture(kind, elapsed, offset);
      particles(kind, elapsed, offset);
      ctx.restore();
    }
  }

  function animate(now) {
    frame = 0;
    if (!visible || !active() || !bands.length) {
      previous = 0;
      return;
    }
    if (!previous || now - previous >= 1000 / 30) {
      if (previous && !reduced.matches) elapsed += Math.min(now - previous, 100) / 1000;
      previous = now;
      paint();
    }
    if (!reduced.matches) frame = requestAnimationFrame(animate);
  }

  function wake() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    previous = 0;
    if (visible && active() && bands.length) frame = requestAnimationFrame(animate);
  }

  new ResizeObserver(measure).observe(scroll);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    wake();
  }).observe(scroll);
  scroll.addEventListener('scroll', wake, { passive: true });
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('stellar:visibility', wake);
  window.addEventListener('pageshow', wake);
  reduced.addEventListener('change', wake);
  return measure;
}
