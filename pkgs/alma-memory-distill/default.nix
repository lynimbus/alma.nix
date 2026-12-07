{
  lib,
  stdenvNoCC,
  makeWrapper,
  nodejs_24,
  sqlite,
}:
stdenvNoCC.mkDerivation {
  pname = "alma-memory-distill";
  version = "0.2.0";

  src = ./.;

  nativeBuildInputs = [ makeWrapper ];
  buildInputs = [ nodejs_24 ];
  nativeCheckInputs = [
    nodejs_24
    sqlite
  ];

  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall

    install -Dm755 alma-memory-distill.mjs $out/libexec/alma-memory-distill/alma-memory-distill.mjs
    makeWrapper ${nodejs_24}/bin/node $out/bin/alma-memory-distill \
      --add-flags "$out/libexec/alma-memory-distill/alma-memory-distill.mjs" \
      --suffix PATH : ${lib.makeBinPath [ sqlite ]}

    runHook postInstall
  '';

  doCheck = true;
  checkPhase = ''
    runHook preCheck

    node --test alma-memory-distill.test.mjs

    runHook postCheck
  '';

  meta = {
    description = "Incremental read-only memory distiller from Alma chat_threads.db to MEMORY.md";
    mainProgram = "alma-memory-distill";
    platforms = lib.platforms.unix;
  };
}
