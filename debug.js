// Fenêtre de debug : charger après app.js, qu'elle réutilise sans le modifier.
(() => {
  const S = 640;
  let source = null, boxes = [], selected = null;

  document.head.insertAdjacentHTML('beforeend', `<style>
    #dbgOpen{position:fixed;left:8px;bottom:80px;z-index:65;padding:8px 12px;border-radius:8px;background:#1e4b48;color:#fff;font-size:12px}
    #dbg{position:fixed;inset:0;z-index:70;background:#10201f;color:#eef;overflow:auto;padding:12px;font-size:13px}
    #dbg[hidden]{display:none}
    #dbg button,#dbg label.f{background:#2c6b67;color:#fff;padding:7px 10px;border-radius:6px;cursor:pointer}
    #dbg .bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px}
    #dbg .main{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-start}
    #dbgView{flex:1 1 320px;max-width:100%;height:auto;cursor:crosshair}
    #dbgInfo{flex:1 1 320px;min-width:0}
    #dbgInfo canvas{background:#000;border:1px solid #567;image-rendering:pixelated}
    #dbg .imgs{display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin:6px 0}
    #dbg figure{margin:0;text-align:center}
    #dbg .p{display:grid;grid-template-columns:64px 1fr 52px;gap:6px;align-items:center}
    #dbg .p i{display:block;height:8px;background:#f5b942}
  </style>`);

  document.body.insertAdjacentHTML('beforeend', `
    <button id="dbgOpen">Debug</button>
    <div id="dbg" hidden>
      <div class="bar">
        <label class="f">Importer une photo<input id="dbgFile" type="file" accept="image/*" hidden></label>
        <button id="dbgLast">Dernier scan</button>
        <button id="dbgClose">Fermer</button>
        <label>Seuil YOLO <input id="dbgConf" type="range" min="0.05" max="0.9" step="0.05" value="0.45"> <b id="dbgConfV">0.45</b></label>
        <label><input id="dbgNms" type="checkbox" checked> Montrer les boîtes retirées par le NMS</label>
      </div>
      <p id="dbgStatus">Choisis une image.</p>
      <div class="main"><canvas id="dbgView"></canvas><div id="dbgInfo"></div></div>
    </div>`);

  const $ = id => document.getElementById(id);

  // Même préparation que runYoloObbInference, avec un seuil réglable
  async function detect(canvas, thresh) {
    const input = document.createElement('canvas');
    input.width = input.height = S;
    const ctx = input.getContext('2d');
    const scale = Math.min(S / canvas.width, S / canvas.height);
    const dx = (S - canvas.width * scale) / 2, dy = (S - canvas.height * scale) / 2;
    ctx.fillStyle = '#727272';
    ctx.fillRect(0, 0, S, S);
    ctx.drawImage(canvas, dx, dy, canvas.width * scale, canvas.height * scale);
    const { data } = ctx.getImageData(0, 0, S, S);
    const plane = S * S, f = new Float32Array(3 * plane);
    for (let p = 0; p < plane; p++)
      for (let c = 0; c < 3; c++) f[c * plane + p] = data[p * 4 + c] / 255;
    const out = await sessionYolo.run({ [sessionYolo.inputNames[0]]: new ort.Tensor('float32', f, [1, 3, S, S]) });
    const t = out[sessionYolo.outputNames[0]], d = t.data, n = t.dims[2];
    const found = [];
    for (let i = 0; i < n; i++) {
      const conf = d[4 * n + i];
      if (conf < thresh) continue;
      const w = d[2 * n + i] / scale, h = d[3 * n + i] / scale, angle = d[5 * n + i];
      const pts = getObbCorners((d[i] - dx) / scale, (d[n + i] - dy) / scale, w, h, angle);
      found.push({ conf, w, h, angle, pts, scale });
    }
    return found;
  }

  async function analyse() {
    if (!source) return;
    $('dbgStatus').textContent = 'Analyse en cours...';
    $('dbgInfo').innerHTML = '';
    selected = null;
    try {
      await initOnnxSessions();
      boxes = await detect(source, +$('dbgConf').value);
      boxes.sort((a, b) => b.conf - a.conf);
      const kept = new Set(applyRotatedNMS([...boxes], 0.30));
      boxes.forEach((b, i) => { b.id = i + 1; b.kept = kept.has(b); });
      $('dbgStatus').textContent = `${boxes.length} boîtes brutes, ${kept.size} gardées par le NMS. Clique sur une boîte.`;
      draw();
    } catch (e) {
      console.error(e);
      $('dbgStatus').textContent = 'Erreur : ' + e.message;
    }
  }

  const visible = () => boxes.filter(b => b.kept || $('dbgNms').checked);

  function draw() {
    const v = $('dbgView'), ctx = v.getContext('2d');
    v.width = source.width;
    v.height = source.height;
    ctx.drawImage(source, 0, 0);
    const line = Math.max(2, source.width / 400);
    ctx.font = `bold ${Math.max(14, source.width / 50)}px sans-serif`;
    [...visible()].reverse().concat(selected ? [selected] : []).forEach(b => {
      ctx.beginPath();
      b.pts.forEach((p, k) => k ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
      ctx.closePath();
      ctx.setLineDash(b.kept ? [] : [line * 3, line * 2]);
      ctx.lineWidth = b === selected ? line * 2 : line;
      ctx.strokeStyle = b === selected ? '#ff00ff' : b.kept ? '#00ff00' : '#ffa500';
      ctx.stroke();
      if (b.kept || b === selected) {
        ctx.fillStyle = ctx.strokeStyle;
        ctx.fillText(b.id, b.pts[0].x, b.pts[0].y - 4);
      }
    });
  }

  // Appelle predictMicroCNN de l'appli et récupère au passage tous les logits
  async function classify(session, canvas, isRank, names) {
    let logits;
    const spy = {
      inputNames: session.inputNames,
      run: async feeds => {
        const o = await session.run(feeds);
        logits = Array.from(o[Object.keys(o)[0]].data);
        return o;
      }
    };
    await predictMicroCNN(spy, canvas, isRank);
    const max = Math.max(...logits);
    const exp = logits.map(l => Math.exp(l - max));
    const sum = exp.reduce((a, b) => a + b, 0);
    return exp.map((e, i) => ({ name: names[i], p: e / sum })).sort((a, b) => b.p - a.p);
  }

  function redness(canvas) {
    const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    const px = [];
    for (let i = 0; i < d.length; i += 4)
      px.push({ r: d[i], g: d[i + 1], l: .299 * d[i] + .587 * d[i + 1] + .114 * d[i + 2] });
    const dark = px.sort((a, b) => a.l - b.l).slice(0, Math.floor(px.length * .3));
    const med = k => dark.map(p => p[k]).sort((a, b) => a - b)[dark.length >> 1];
    return med('r') - med('g');
  }

  function figure(parent, canvas, text, width) {
    const fig = document.createElement('figure');
    canvas.style.width = width + 'px';
    const cap = document.createElement('figcaption');
    cap.textContent = text;
    fig.append(canvas, cap);
    parent.append(fig);
  }

  function otsuMask(mat) {
    const gray = new cv.Mat(), bw = new cv.Mat();
    cv.cvtColor(mat, gray, cv.COLOR_RGBA2GRAY);
    cv.threshold(gray, bw, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    if (cv.mean(bw)[0] < 127) cv.bitwise_not(bw, bw);
    cv.bitwise_not(bw, bw);
    const c = document.createElement('canvas');
    cv.imshow(c, bw);
    gray.delete(); bw.delete();
    return c;
  }

  async function inspectWarp(mat, title, parent) {
    const block = document.createElement('section');
    const imgs = document.createElement('div');
    imgs.className = 'imgs';
    const corner = document.createElement('canvas');
    cv.imshow(corner, mat);
    const { rankCanvas, suitCanvas } = splitComponentsCv(mat);
    figure(imgs, corner, 'Redressé', 90);
    figure(imgs, otsuMask(mat), 'Otsu', 90);
    figure(imgs, rankCanvas, 'Entrée rang', 90);
    figure(imgs, suitCanvas, 'Entrée enseigne', 90);
    const ranks = await classify(sessionRanks, rankCanvas, true, RANKS_CLASSES);
    const suits = await classify(sessionSuits, suitCanvas, false, SUITS_CLASSES);
    const bars = list => list.map(x =>
      `<div class="p"><span>${x.name}</span><span><i style="width:${x.p * 100}%"></i></span><span>${(x.p * 100).toFixed(1)}%</span></div>`).join('');
    const c = redness(suitCanvas);
    block.innerHTML = `<h3>${title} : ${ranks[0].name} ${suits[0].name}</h3>`;
    block.append(imgs);
    block.insertAdjacentHTML('beforeend',
      `<p>Rouge − vert = ${c} (${c > 25 ? 'plutôt rouge' : 'plutôt noir'})</p>
       <p>Rang</p>${bars(ranks.slice(0, 4))}<p>Enseigne</p>${bars(suits)}`);
    parent.append(block);
  }

  async function inspect(box) {
    const info = $('dbgInfo');
    info.innerHTML = `<p>Boîte ${box.id} : confiance ${box.conf.toFixed(3)}, ${box.kept ? 'gardée' : 'retirée'} par le NMS.<br>
      Angle ${(box.angle * 180 / Math.PI).toFixed(1)}°, taille ${box.w.toFixed(0)}×${box.h.toFixed(0)} px,
      soit ${(box.w * box.scale).toFixed(0)}×${(box.h * box.scale).toFixed(0)} px vus par YOLO.</p>`;
    const o = orderPoints(box.pts);
    if (new Set([o.tl, o.tr, o.br, o.bl]).size < 4)
      info.insertAdjacentHTML('beforeend', '<p><b>orderPoints utilise deux fois le même coin : redressement faux.</b></p>');
    const mat = cv.imread(source);
    const warped = warpCornerCv(mat, box.pts, 120, 180);
    const flipped = new cv.Mat();
    cv.flip(warped, flipped, -1);
    try {
      await inspectWarp(warped, 'Comme le scan', info);
      await inspectWarp(flipped, 'Tourné à 180°', info);
    } catch (e) {
      console.error(e);
      info.insertAdjacentHTML('beforeend', `<p>Erreur : ${e.message}</p>`);
    } finally {
      mat.delete(); warped.delete(); flipped.delete();
    }
  }

  function inside(p, poly) {
    let hit = false;
    for (let i = 0, j = 3; i < 4; j = i++) {
      const a = poly[i], b = poly[j];
      if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) hit = !hit;
    }
    return hit;
  }

  let busy = false;
  $('dbgView').onclick = async e => {
    if (busy || !source) return;
    const v = $('dbgView'), r = v.getBoundingClientRect();
    const p = { x: (e.clientX - r.left) * v.width / r.width, y: (e.clientY - r.top) * v.height / r.height };
    const hits = visible().filter(b => inside(p, b.pts));
    if (!hits.length) return;
    // Reclique au même endroit pour passer à la boîte superposée suivante
    selected = hits[(hits.indexOf(selected) + 1) % hits.length];
    draw();
    busy = true;
    await inspect(selected);
    busy = false;
  };

  $('dbgFile').onchange = e => {
    const file = e.target.files[0];
    if (!file) return;
    const img = new Image();
    img.onload = () => {
      source = document.createElement('canvas');
      source.width = img.width;
      source.height = img.height;
      source.getContext('2d').drawImage(img, 0, 0);
      URL.revokeObjectURL(img.src);
      analyse();
    };
    img.src = URL.createObjectURL(file);
    e.target.value = '';
  };
  $('dbgLast').onclick = () => {
    if (!currentPhotoCanvas) { $('dbgStatus').textContent = 'Aucun scan en mémoire : fais un scan ou importe une photo.'; return; }
    source = currentPhotoCanvas;
    analyse();
  };
  $('dbgConf').oninput = e => $('dbgConfV').textContent = (+e.target.value).toFixed(2);
  $('dbgConf').onchange = analyse;
  $('dbgNms').onchange = () => source && draw();
  $('dbgOpen').onclick = () => $('dbg').hidden = false;
  $('dbgClose').onclick = () => $('dbg').hidden = true;
})();
