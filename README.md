# Site

```
index.html            main page: list of projects
style.css             shared styles (the only CSS)
map/index.html        page with title + embedded game
map/game/             Godot web export goes here
sfhillsbiking/        SF hills project
CNAME                 your domain, for GitHub Pages
```

## Preview locally

Godot builds don't run from `file://`, so use a tiny server:

```
cd site
python -m http.server 8000
```

Then open http://localhost:8000

## Export the map generator from Godot (4.3 or newer)

1. Project > Project Settings > Rendering > Renderer: **Compatibility**
   (the web only supports this renderer).
2. Project > Export > Add... > **Web**. Install export templates if asked.
3. In the Web preset, leave **Thread Support off** (single-threaded).
   That way no special server headers are needed and it works on any host.
4. Export Project, uncheck "Export With Debug",
   and set the path to `site/map/game/index.html`.
   Keep the file name `index.html`; Godot expects its files to keep the
   names they were exported with.

If the project is in C#, it can't be exported to the web in Godot 4.

## Hosting: GitHub Pages

Godot's `.wasm` file is around 35 MB, which is over Cloudflare Pages'
25 MiB per-file limit, so GitHub Pages (100 MB per file) is the simplest
free choice.

1. Create a repo, put the contents of `site/` at its root, push.
2. Repo > Settings > Pages > Source: deploy from branch `main`, folder `/ (root)`.
3. Custom domain: the `CNAME` file already holds it. At your registrar, add
   four A records on the apex (`@`):
   185.199.108.153, 185.199.109.153, 185.199.110.153, 185.199.111.153
   and a CNAME for `www` pointing to `<your-github-username>.github.io`.
4. Back in Settings > Pages, tick **Enforce HTTPS** once the certificate is ready.

## Adding a project

Add one `<li>` to `index.html` and, if it has its own page,
copy `sfhillsbiking/index.html` into a new folder as a starting point.
