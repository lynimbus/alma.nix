{
  lib,
  stdenvNoCC,
  makeWrapper,
  nodejs_24,
  git,
  sqlite,
}:
stdenvNoCC.mkDerivation {
  pname = "alma-memory";
  version = "0.1.0";

  src = ./.;

  nativeBuildInputs = [ makeWrapper ];
  buildInputs = [ nodejs_24 ];
  nativeCheckInputs = [
    nodejs_24
    git
    sqlite
  ];

  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall

    mkdir -p $out/libexec/alma-memory/bin $out/libexec/alma-memory/src
    install -Dm755 bin/alma-memory.mjs $out/libexec/alma-memory/bin/alma-memory.mjs
    install -Dm644 src/*.mjs $out/libexec/alma-memory/src/

    makeWrapper ${nodejs_24}/bin/node $out/bin/alma-memory \
      --add-flags "$out/libexec/alma-memory/bin/alma-memory.mjs" \
      --suffix PATH : ${
        lib.makeBinPath [
          git
          sqlite
        ]
      }

    makeWrapper ${nodejs_24}/bin/node $out/bin/alma-memory-mcp \
      --add-flags "$out/libexec/alma-memory/bin/alma-memory.mjs" \
      --add-flags "mcp" \
      --suffix PATH : ${
        lib.makeBinPath [
          git
          sqlite
        ]
      }

    runHook postInstall
  '';

  doCheck = true;
  checkPhase = ''
    runHook preCheck

    export HOME=$TMPDIR/home
    mkdir -p "$HOME"
    node --test test/*.test.mjs

    runHook postCheck
  '';

  meta = {
    description = "Tiered hot/cold memory engine for Alma (Git MemFS blocks + SQLite FTS5 archive + MCP)";
    mainProgram = "alma-memory";
    platforms = lib.platforms.unix;
  };
}
