{
  lib,
  stdenv,
  stdenvNoCC,
  fetchurl,
  unzip,
  autoPatchelfHook,
  patchelfUnstable,
  makeWrapper,
  wrapGAppsHook3,
  alsa-lib,
  cairo,
  fontconfig,
  freetype,
  gdk-pixbuf,
  glib,
  glib-networking,
  grim,
  gst_all_1,
  gtk3,
  webkitgtk_4_1,
  harfbuzz,
  hicolor-icon-theme,
  libayatana-appindicator,
  libdrm,
  libepoxy,
  libgcc,
  libpulseaudio,
  libsecret,
  libsoup_3,
  libx11,
  libxcb,
  libxkbcommon,
  mesa,
  pango,
  shared-mime-info,
  wtype,
  # The release archive is the only source: it carries the native shell, the
  # node server with its prebuilt native modules, and the renderer bundle, none
  # of which is built here. Flake builds pass version, url and sha256 parsed
  # from the locked alma-release input; defaults keep standalone callPackage working.
  version ? "0.4.1806",
  url ? "https://github.com/yetone/alma-releases/releases/download/v${version}/alma-${version}-linux-x64.zip",
  sha256 ? null,
  hash ? "sha256-pB4BY3nPnzEjN4Ds62CWGNHBrj1aZ7giU9q1g/1tey0=",
}:

let
  src = fetchurl (
    {
      inherit url;
    }
    // (if sha256 != null then { inherit sha256; } else { inherit hash; })
  );

  readabilitySrc = fetchurl {
    url = "https://registry.npmjs.org/@mozilla/readability/-/readability-0.6.0.tgz";
    hash = "sha256-bTw8xQ2tUbVDkl3q3GbVtYzSJi0dWF8q4KRJdWJ62Rk=";
  };

  # The release's two big binaries need different patchelf: 0.15.2 writes a
  # --set-rpath into the ~77MB Go shell that leaves it dying with SIGSEGV,
  # while patchelfUnstable (0.19.x) rewrites it cleanly; on the ~121MB node
  # runtime it is the other way round. Both are invoked explicitly in postFixup.
  # The damage is silent, which is why the install check below is not optional.

  # The shell reaches GTK, WebKit and libsecret through cgo, so those land in
  # DT_NEEDED and autoPatchelfHook resolves them from buildInputs. The node
  # server and its native modules reach the rest the same way; the libraries
  # below are what the app links or dlopen's by bare name, and every one of
  # them also has to be on the rpath for the dlopen half.
  runtimeLibs = map lib.getLib [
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
  ];

  # WebKit plays media through GStreamer, which it finds through the plugin
  # path rather than through a NEEDED entry.
  gstPlugins = with gst_all_1; [
    gstreamer
    gst-plugins-base
    gst-plugins-good
    gst-libav
  ];
in
stdenvNoCC.mkDerivation {
  pname = "alma";
  inherit version src;

  # The zip holds one top-level `Alma` directory with the release's layout,
  # the same files the .deb installs under /opt/alma.
  sourceRoot = "Alma";

  nativeBuildInputs = [
    autoPatchelfHook
    makeWrapper
    unzip
    wrapGAppsHook3
  ];

  # WebKit's compositor is the reason for the second list: it reaches GL, DRM,
  # Wayland and X11 by name from the renderer process, and which of them it
  # asks for depends on the session it starts in, so the rpath carries both
  # stacks while the shell itself names only the GTK one.
  buildInputs =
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
    ];

  # GTK, WebKit and the pixbuf loaders are opened with a bare dlopen from the
  # shell, so they never reach DT_NEEDED and only the rpath makes the loader
  # find them; autoPatchelfHook writes that rpath from this list.
  runtimeDependencies = runtimeLibs;

  # Two of the ws addons ship a musl build beside the glibc one; the loader
  # never picks the musl file here, and its interpreter is not in the closure.
  autoPatchelfIgnoreMissingDeps = [ "libc.musl-x86_64.so.1" ];

  # The release ships no source and nothing is compiled, so there is nothing to
  # configure or build; the unpacked tree is installed as it is.
  dontConfigure = true;
  dontBuild = true;

  # The app resolves its resources from the directory of its own executable:
  # alma-server/ (the node server, its node_modules, the Go server, and the
  # bun/uv/rtk/whisper binaries it spawns). They are files of the release, not
  # of a build, so they are installed beside the binary rather than wrapped in a
  # data path.
  installPhase = ''
    runHook preInstall

    mkdir -p $out/lib/alma
    install -Dm755 alma $out/lib/alma/alma
    cp -r alma-server $out/lib/alma/

    # Upstream omits @mozilla/readability from alma-server's bundled node_modules,
    # causing `alma browser read` (readability-source) to fail with HTTP 500.
    # Install it declaratively only when absent so upstream inclusion won't collide.
    if [ ! -e "$out/lib/alma/alma-server/lib/node_modules/@mozilla/readability/Readability.js" ] &&
       [ ! -e "$out/lib/alma/alma-server/node_modules/@mozilla/readability/Readability.js" ]; then
      mkdir -p "$out/lib/alma/alma-server/node_modules/@mozilla/readability"
      tar -xzf ${readabilitySrc} --strip-components=1 --no-same-owner \
        -C "$out/lib/alma/alma-server/node_modules/@mozilla/readability"
    fi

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
  dontWrapGApps = true;

  # The upstream release puts the GUI under /opt/alma and installs the Node
  # CLI script to ~/.local/bin/alma on first start. Expose both declaratively
  # in $out/bin (alma-desktop for the GUI and alma for the CLI), tell the
  # shell not to write ~/.local/bin/alma, and append the bundled bun/uv dirs
  # plus grim/wtype (for Wayland mobile remote desktop via wlroots protocols)
  # to PATH.
  preFixup = ''
    makeWrapper $out/lib/alma/alma $out/bin/alma-desktop \
      "''${gappsWrapperArgs[@]}" \
      --set ALMA_FA6_NO_CLI 1 \
      --suffix PATH : "$out/lib/alma/alma-server/resources/bun:$out/lib/alma/alma-server/resources/uv:${
        lib.makeBinPath [
          grim
          wtype
        ]
      }"

    makeWrapper $out/lib/alma/alma-server/runtime/node $out/bin/alma \
      --add-flags "$out/lib/alma/alma-server/resources/cli/alma" \
      --suffix PATH : "$out/lib/alma/alma-server/runtime:$out/lib/alma/alma-server/resources/bun:$out/lib/alma/alma-server/resources/uv"
  '';

  # The patch order is the point: one autoPatchelf with stdenv's 0.15.2 covers
  # the node runtime, the native modules and the bun/uv/rtk/whisper binaries it
  # spawns, and then the shell is put back from the unpacked release and
  # patched again with 0.19.2. Letting the hook run on its own would leave the
  # shell corrupted, because a postFixup of this derivation is read before the
  # hook's own entry in postFixupHooks.
  dontAutoPatchelf = true;

  postFixup = ''
    autoPatchelf -- $out

    install -Dm755 "$NIX_BUILD_TOP/$sourceRoot/alma" $out/lib/alma/alma
    PATH=${patchelfUnstable}/bin:$PATH autoPatchelf --no-recurse -- $out/lib/alma/alma
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck

    # The node runtime the server is: this is where a corrupted patch of the
    # release's 121MB node binary shows up first.
    $out/lib/alma/alma-server/runtime/alma-server --version | grep -q '^v'

    # The shell dlopen's GTK through its rpath before it looks at the display,
    # and a corrupted patch of the other big binary dies silently instead.
    # Being told there is no display is the pass.
    export HOME=$TMPDIR/home
    mkdir -p "$HOME"
    gui_out=$(DISPLAY= WAYLAND_DISPLAY= $out/bin/alma-desktop --version 2>&1 || true)
    grep -q 'cannot open display' <<<"$gui_out"

    $out/bin/alma --help | grep -q '^Alma CLI'

    $out/lib/alma/alma-server/runtime/node --input-type=module -e \
      "import { createRequire } from 'node:module'; createRequire('$out/lib/alma/alma-server/lib/server.mjs').resolve('@mozilla/readability/Readability.js');"

    runHook postInstallCheck
  '';

  # Upstream shares yetone/alma-releases across desktop (v0.4.x) and mobile
  # (android-v6.x) releases; restrict nix-update to desktop tags.
  passthru.bump = [
    "--version-regex=^v([0-9.]+)$"
    "--build"
  ];

  meta = {
    description = "Agent harness and GUI client for Claude Code, Codex, Antigravity and pi";
    homepage = "https://alma.now";
    changelog = "https://github.com/yetone/alma-releases/releases/tag/v${version}";
    # The download is free but the app itself ships under a custom licence with
    # no source, so nixpkgs has no free licence to name.
    license = lib.licenses.unfree;
    mainProgram = "alma";
    platforms = [ "x86_64-linux" ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
