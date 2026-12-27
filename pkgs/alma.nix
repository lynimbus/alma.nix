{
  lib,
  stdenv,
  stdenvNoCC,
  fetchurl,
  unzip,
  makeWrapper,
  extraEnv ? { },
  extraArgs ? [ ],
  # Linux-only dependencies (optional so Darwin evaluation succeeds via callPackage)
  autoPatchelfHook ? null,
  patchelfUnstable ? null,
  wrapGAppsHook3 ? null,
  alsa-lib ? null,
  cairo ? null,
  fontconfig ? null,
  freetype ? null,
  gdk-pixbuf ? null,
  glib ? null,
  glib-networking ? null,
  grim ? null,
  gst_all_1 ? null,
  gtk3 ? null,
  webkitgtk_4_1 ? null,
  harfbuzz ? null,
  hicolor-icon-theme ? null,
  libayatana-appindicator ? null,
  libdrm ? null,
  libepoxy ? null,
  libgcc ? null,
  libpulseaudio ? null,
  libsecret ? null,
  libsoup_3 ? null,
  libx11 ? null,
  libxcb ? null,
  libxkbcommon ? null,
  mesa ? null,
  pango ? null,
  shared-mime-info ? null,
  wtype ? null,
}:

let
  inherit (stdenv.hostPlatform)
    system
    isLinux
    isDarwin
    isAarch64
    ;

  # Single source of truth for upstream desktop release discovery and archive URLs.
  # Upstream shares yetone/alma-releases across desktop (vX.Y.Z) and mobile
  # (android-v6.x) releases.
  releaseRepo = "yetone/alma-releases";
  releaseTagRegex = "^v([0-9]+\\.[0-9]+\\.[0-9]+)$";
  releaseArchiveTemplate = "alma-{version}-{platform}.zip";
  releaseUrlTemplate = "https://github.com/${releaseRepo}/releases/download/v{version}/${releaseArchiveTemplate}";

  sources = {
    x86_64-linux = {
      platform = "linux-x64";
      hash = "sha256-/09A8ewoeqFmS6RleaZH1491KNGz6MqemGhgVsOs7bY=";
    };
    aarch64-linux = {
      platform = "linux-arm64";
      hash = "sha256-bgiez379/QsnsiAKlSKk2e+5/0tfGKDXpvNW7WHqmII=";
    };
    x86_64-darwin = {
      platform = "mac-x64";
      hash = "sha256-eSB1XwYE36nSdXAMJAWcbayoSfbbKWipW7Os6hPwwn8=";
    };
    aarch64-darwin = {
      platform = "mac-arm64";
      hash = "sha256-Xjd2BJBlE7bIoxr8qUHputFkqNqpsHmmVXai/ThrmY0=";
    };
  };

  sourceInfo =
    sources.${system}
      or (throw "alma: unsupported system ${system} (supported: ${lib.concatStringsSep ", " (builtins.attrNames sources)})");

  # User-supplied wrapper overrides for alma-desktop (e.g. WEBKIT_DISABLE_DMABUF_RENDERER=1
  # on Wayland/NVIDIA systems or extra CLI flags).
  extraWrapperFlags =
    lib.concatLists (
      lib.mapAttrsToList (name: value: [
        "--set"
        name
        (toString value)
      ]) extraEnv
    )
    ++ lib.concatMap (arg: [
      "--add-flag"
      arg
    ]) extraArgs;

  extraWrapperArgs = lib.optionalString (extraWrapperFlags != [ ]) (
    " " + lib.escapeShellArgs extraWrapperFlags
  );

  # The release's two big Linux binaries need different patchelf: 0.15.2 writes a
  # --set-rpath into the ~77MB Go shell that leaves it dying with SIGSEGV,
  # while patchelfUnstable (0.19.x) rewrites it cleanly; on the ~121MB node
  # runtime it is the other way round. Both are invoked explicitly in postFixup.
  # The damage is silent, which is why the install check below is not optional.

  # The shell reaches GTK, WebKit and libsecret through cgo, so those land in
  # DT_NEEDED and autoPatchelfHook resolves them from buildInputs. The node
  # server and its native modules reach the rest the same way; the libraries
  # below are what the app links or dlopen's by bare name, and every one of
  # them also has to be on the rpath for the dlopen half.
  runtimeLibs = lib.optionals isLinux (
    map lib.getLib [
      alsa-lib
      cairo
      fontconfig
      freetype
      gdk-pixbuf
      glib
      gtk3
      webkitgtk_4_1
      harfbuzz
      hicolor-icon-theme
      libayatana-appindicator
      libepoxy
      libsecret
      libsoup_3
      pango
      shared-mime-info
      # libstdc++ and libgomp for the node runtime and its native modules.
      stdenv.cc.cc.lib
    ]
  );

  # WebKit plays media through GStreamer, which it finds through the plugin
  # path rather than through a NEEDED entry.
  gstPlugins = lib.optionals isLinux (
    with gst_all_1;
    [
      gstreamer
      gst-plugins-base
      gst-plugins-good
      gst-libav
    ]
  );

  serverDir =
    if isDarwin then
      "$out/Applications/Alma.app/Contents/Resources/alma-server"
    else
      "$out/lib/alma/alma-server";
in
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "alma";
  version = "0.4.3050";

  # The release archive is the only source: it carries the native shell, the
  # node server with its prebuilt native modules, and the renderer bundle, none
  # of which is built here. Pinned to the immutable GitHub Release tag URL.
  src = fetchurl {
    url =
      builtins.replaceStrings [ "{version}" "{platform}" ] [ finalAttrs.version sourceInfo.platform ]
        releaseUrlTemplate;
    inherit (sourceInfo) hash;
  };

  # Linux zips hold one top-level `Alma` directory; macOS zips hold `Alma.app`.
  sourceRoot = if isDarwin then "Alma.app" else "Alma";

  nativeBuildInputs = [
    makeWrapper
    unzip
  ]
  ++ lib.optionals isLinux [
    autoPatchelfHook
    wrapGAppsHook3
  ];

  # WebKit's compositor is the reason for the second list: it reaches GL, DRM,
  # Wayland and X11 by name from the renderer process, and which of them it
  # asks for depends on the session it starts in, so the rpath carries both
  # stacks while the shell itself names only the GTK one.
  buildInputs = lib.optionals isLinux (
    runtimeLibs
    ++ gstPlugins
    ++ [
      # WebKit's HTTPS stack finds the GIO TLS module this carries.
      glib-networking
      libdrm
      libgcc
      libpulseaudio
      libx11
      libxcb
      libxkbcommon
      mesa
    ]
  );

  # GTK, WebKit and the pixbuf loaders are opened with a bare dlopen from the
  # shell, so they never reach DT_NEEDED and only the rpath makes the loader
  # find them; autoPatchelfHook writes that rpath from this list.
  runtimeDependencies = runtimeLibs;

  # The utf-8-validate ws addon ships a musl build beside the glibc one; the
  # loader never picks the musl file here, and its interpreter is not in the closure.
  autoPatchelfIgnoreMissingDeps = lib.optionals isLinux [
    (if isAarch64 then "libc.musl-aarch64.so.1" else "libc.musl-x86_64.so.1")
  ];

  # The release ships no source and nothing is compiled, so there is nothing to
  # configure or build; the unpacked tree is installed as it is.
  dontConfigure = true;
  dontBuild = true;

  # The app resolves its resources from the directory of its own executable:
  # alma-server/ (the node server, its node_modules, the Go server, and the
  # bun/uv/rtk/whisper binaries it spawns). They are files of the release, not
  # of a build, so they are installed beside the binary rather than wrapped in a
  # data path.
  installPhase =
    if isDarwin then
      ''
        runHook preInstall

        mkdir -p "$out/Applications/Alma.app"
        cp -a . "$out/Applications/Alma.app"

        # Disable the app's built-in updater so it never tries to mutate /nix/store.
        rm -f "$out/Applications/Alma.app/Contents/Resources/app-update.yml"

        if [ -f "$out/Applications/Alma.app/Contents/Resources/THIRD_PARTY_NOTICES.md" ]; then
          install -Dm644 "$out/Applications/Alma.app/Contents/Resources/THIRD_PARTY_NOTICES.md" \
            "$out/share/licenses/alma/THIRD_PARTY_NOTICES.md"
        fi

        runHook postInstall
      ''
    else
      ''
        runHook preInstall

        mkdir -p $out/lib/alma
        install -Dm755 alma $out/lib/alma/alma
        cp -r alma-server $out/lib/alma/

        # The app's own updater would download a release and rewrite the files
        # under $out, which the store does not allow and which a rebuild has to do
        # anyway. Without the feed file the update check stays off.
        rm -f $out/lib/alma/app-update.yml

        install -Dm644 alma.desktop $out/share/applications/alma.desktop
        substituteInPlace $out/share/applications/alma.desktop \
          --replace-fail "Exec=alma %U" "Exec=alma-desktop %U"
        install -Dm644 alma.png $out/share/icons/hicolor/512x512/apps/alma.png
        install -Dm644 alma-256x256.png $out/share/icons/hicolor/256x256/apps/alma.png
        install -Dm644 THIRD_PARTY_NOTICES.md $out/share/licenses/alma/THIRD_PARTY_NOTICES.md

        runHook postInstall
      '';

  # GTK, WebKit and the pixbuf loaders are opened from the store by name, so the
  # schemas, the loader cache and the TLS GIO module need the environment a
  # wrapped GTK app gets. The hook fills gappsWrapperArgs in preFixup and would
  # wrap $out/bin, which is why it wraps the executable in lib instead.
  dontWrapGApps = isLinux;

  # The upstream release puts the GUI under /opt/alma (Linux) or Alma.app (macOS)
  # and installs the Node CLI script to ~/.local/bin/alma on first start. Expose
  # both declaratively in $out/bin (alma-desktop for the GUI and alma for the CLI),
  # tell the shell not to write ~/.local/bin/alma, and append bundled bun/uv dirs
  # (plus grim/wtype on Linux for Wayland mobile remote desktop) to PATH.
  preFixup =
    if isDarwin then
      ''
        mkdir -p $out/bin
        makeWrapper "$out/Applications/Alma.app/Contents/MacOS/Alma" "$out/bin/alma-desktop" \
          --set ALMA_FA6_NO_CLI 1 \
          --suffix PATH : "${serverDir}/resources/bun:${serverDir}/resources/uv"${extraWrapperArgs}

        makeWrapper "${serverDir}/runtime/node" "$out/bin/alma" \
          --add-flags "${serverDir}/resources/cli/alma" \
          --suffix PATH : "${serverDir}/runtime:${serverDir}/resources/bun:${serverDir}/resources/uv"
      ''
    else
      ''
        makeWrapper $out/lib/alma/alma $out/lib/alma/alma-desktop \
          --argv0 alma-desktop \
          "''${gappsWrapperArgs[@]}" \
          --set ALMA_FA6_NO_CLI 1 \
          --suffix PATH : "${serverDir}/resources/bun:${serverDir}/resources/uv:${
            lib.makeBinPath [
              grim
              wtype
            ]
          }"${extraWrapperArgs}
        mkdir -p $out/bin
        ln -s ../lib/alma/alma-desktop $out/bin/alma-desktop

        makeWrapper "${serverDir}/runtime/node" $out/bin/alma \
          --add-flags "${serverDir}/resources/cli/alma" \
          --suffix PATH : "${serverDir}/runtime:${serverDir}/resources/bun:${serverDir}/resources/uv"
      '';

  # On Linux, autoPatchelf with stdenv's patchelf 0.15.2 targets
  # $out/lib/alma/alma-server directly (covering the node runtime, native modules,
  # and bun/uv/rtk/whisper binaries), while patchelfUnstable (0.19.x) patches the
  # clean $out/lib/alma/alma Go shell binary once without overwriting it.
  dontAutoPatchelf = isLinux;

  postFixup = lib.optionalString isLinux ''
    autoPatchelf -- $out/lib/alma/alma-server
    PATH=${patchelfUnstable}/bin:$PATH autoPatchelf --no-recurse -- $out/lib/alma/alma
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck

    # The node runtime the server is: this is where a corrupted patch of the
    # release's 121MB node binary shows up first.
    "${serverDir}/runtime/alma-server" --version | grep -q '^v'

    ${lib.optionalString isLinux ''
      # The shell dlopen's GTK through its rpath before it looks at the display,
      # and a corrupted patch of the other big binary dies silently instead.
      # Being told there is no display is the pass.
      export HOME=$TMPDIR/home
      mkdir -p "$HOME"
      gui_out=$(DISPLAY= WAYLAND_DISPLAY= $out/bin/alma-desktop --version 2>&1 || true)
      grep -q 'cannot open display' <<<"$gui_out"
    ''}

    $out/bin/alma --help | grep -q '^Alma CLI'
    $out/bin/alma --help | grep -q -- '--version'

    # Regression check: upstream >= 0.4.1898 bundles @mozilla/readability in alma-server.
    "${serverDir}/runtime/node" --input-type=module -e \
      "import { createRequire } from 'node:module'; createRequire('${serverDir}/lib/server.mjs').resolve('@mozilla/readability/Readability.js');"

    runHook postInstallCheck
  '';

  passthru.release = {
    repo = releaseRepo;
    tagRegex = releaseTagRegex;
    archiveTemplate = releaseArchiveTemplate;
    urlTemplate = releaseUrlTemplate;
    platforms = lib.mapAttrs (_: info: info.platform) sources;
  };

  meta = {
    description = "Agent harness and GUI client for Claude Code, Codex, Antigravity and pi";
    homepage = "https://alma.now";
    changelog = "https://github.com/${releaseRepo}/releases/tag/v${finalAttrs.version}";
    license = lib.licenses.mit;
    mainProgram = "alma";
    platforms = builtins.attrNames sources;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
})
