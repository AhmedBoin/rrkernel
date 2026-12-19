# The rrkernel video

`rrkernel-explained.mp4` is made from the files in this folder.

`sim.js` is a JavaScript copy of the scheduler in `src/scheduler.rs`, and every timeline in the video comes from it. `node test.js` checks it against the sequences in the kernel's own unit tests.

`video.js` draws the scenes and `index.html` plays them in a browser, with chapters and a seek bar. Open `index.html` to watch it there, or use the copy at https://ahmedboin.github.io/rrkernel/animation/. The buttons, the arrow keys and the space bar move back, forward and pause.

`node export.js` renders the video again. It needs Node 22 or newer, Chrome and ffmpeg. Set `CHROME` if Chrome is not in its default Windows location. The preview in the main README is cut from the video:

```bash
ffmpeg -ss 69.2 -t 28 -i rrkernel-explained.mp4 -vf "fps=12,scale=880:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" preview.gif
```
