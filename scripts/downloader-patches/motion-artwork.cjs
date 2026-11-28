module.exports = function patchMotionArtwork(main) {
  const pattern = /\t{3}exists, err := fileExists\(filepath.Join\((\w+), "(square|tall)_animated_artwork\.mp4"\)\)\n[\s\S]*?\n\t{3}}\n(?=\t{2}})/g;
  let count = 0;
  main = main.replace(pattern, (_text, folder, layout) => {
    count++;
    const variable = layout === 'square' ? 'motionvideoUrlSquare' : 'motionvideoUrlTall';
    return `\t\t\tif err := motionartwork.Ensure(${variable}, filepath.Join(${folder}, "${layout}_animated_artwork.mp4"), Config.FFmpegPath); err != nil {\n\t\t\t\tcounter.Error++\n\t\t\t\treturn fmt.Errorf("complete animated artwork ${layout}: %w", err)\n\t\t\t}\n`;
  });
  if (count !== 5) throw new Error(`Upstream artwork download blocks changed: ${count}/5`);
  return main.replace('\t"main/utils/task"', '\t"main/utils/task"\n\t"main/utils/motionartwork"');
};
