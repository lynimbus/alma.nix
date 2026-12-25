{
  runCommandLocal,
  alma,
}:
runCommandLocal "alma-desktop-${alma.version}"
  {
    pname = "alma-desktop";
    inherit (alma) version;
    meta = alma.meta // {
      description = "GUI desktop client for Alma";
      mainProgram = "alma-desktop";
    };
  }
  ''
    mkdir -p $out/bin $out/share
    ln -s ${alma}/bin/alma-desktop $out/bin/alma-desktop
    for dir in applications icons licenses; do
      if [ -d "${alma}/share/$dir" ]; then
        ln -s "${alma}/share/$dir" "$out/share/$dir"
      fi
    done
    if [ -d "${alma}/Applications" ]; then
      ln -s "${alma}/Applications" "$out/Applications"
    fi
  ''
