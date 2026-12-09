import React, { useState, useRef, useCallback, useMemo, Suspense } from 'react'
import logoJpg from '@assets/logo/drishyam3d_logo.jpg'
import { loadPowerPreference, savePowerPreference } from './lib/gpuPreference.js'
import { buildPaletteActions, filterPaletteActions } from './lib/commandPaletteActions.js'
import { getSceneFeatures, lightGizmoVisible } from './scene-features.js'
import { useEditorFiles } from './hooks/useEditorFiles.js'
import { useRayCoordinator, useViewportResize } from './hooks/useRayCoordinator.js'
import { useEngine } from './hooks/useEngine.js'
import { useSceneState } from './hooks/useSceneState.js'
import { useSplatSettings } from './hooks/useSplatSettings.js'
import { useSplatRelight } from './hooks/useSplatRelight.js'
import { useRayTracingSettings } from './hooks/useRayTracingSettings.js'
import { useAssetActions } from './hooks/useAssetActions.js'
import { useRayModeControls } from './hooks/useRayModeControls.js'
import { usePostEffects } from './hooks/usePostEffects.js'
import { useStatsPolling } from './hooks/useStatsPolling.js'
import { useFullscreen } from './hooks/useFullscreen.js'
import { useFileTrees } from './hooks/useFileTrees.js'
import { useStableFunctions } from './hooks/useStableFunctions.js'
import { EffectsPanel } from './components/EffectsPanel.jsx'
import { ViewportCanvases } from './components/ViewportCanvases.jsx'
import { RayTracingControls } from './components/RayTracingControls.jsx'
import { FloatingControlBar } from './components/FloatingControlBar.jsx'
import { TopMenuBar } from './components/TopMenuBar.jsx'
import { FileExplorer } from './components/FileExplorer.jsx'
import { StatsOverlay } from './components/StatsOverlay.jsx'
import { CommandPalette } from './components/CommandPalette.jsx'
import { ShortcutsModal } from './components/ShortcutsModal.jsx'
import { MinimalLegend } from './components/MinimalLegend.jsx'
import { TileDensityLegend } from './components/TileDensityLegend.jsx'
import { LightGizmo } from './components/LightGizmo.jsx'

// Keeps off-screen light markers clear of the View-mode floating toolbar.
const VIEW_MODE_GIZMO_INSET = Object.freeze({ top: 104 })

// Loaded on first use: CodeMirror is only shown in Studio mode, so View mode never downloads it.
const CodeEditorPanel = React.lazy(() => import('./components/CodeEditorPanel.jsx').then((m) => ({ default: m.CodeEditorPanel })))

export default function App() {
  const isVisualTest = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('test')
  const [backend, setBackend] = useState(isVisualTest ? 'webgpu' : 'webgl')
  const [powerPreference, setPowerPreference] = useState(() => loadPowerPreference())
  const [renderMode, setRenderMode] = useState('raster')
  const [uiMode, setUiMode] = useState('view')
  const [showExplorer, setShowExplorer] = useState(true)
  const [showEditorPanel, setShowEditorPanel] = useState(true)
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false)
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false)
  const [error, setError] = useState(null)
  const [showStats, setShowStats] = useState(false)

  const canvasRef = useRef(null)
  const cpuCanvasRef = useRef(null)
  const engineRef = useRef(null)
  const rayCoordinatorRef = useRef(null)
  const geometryFactoryRef = useRef(null)

  const editor = useEditorFiles({ engineRef, setError, setUiMode, setShowEditorPanel, setIsCommandPaletteOpen })

  useRayCoordinator({ cpuCanvasRef, engineRef, rayCoordinatorRef, setRenderMode, setError })
  useViewportResize(engineRef, rayCoordinatorRef, [uiMode, showExplorer, showEditorPanel])

  // Only WebGPU has an adapter choice; WebGL boots once per backend switch.
  const enginePowerPreference = backend === 'webgpu' ? powerPreference : null

  const engineReady = useEngine({
    canvasRef, engineRef, geometryFactoryRef, rayCoordinatorRef,
    backend, enginePowerPreference, fileContents: editor.fileContents, isVisualTest, setError,
  })

  const scene = useSceneState({ engineRef, geometryFactoryRef, rayCoordinatorRef, engineReady, setError })
  const { sceneKind, hasRayScene, hasHybridScene, rayPaused } = scene
  const splat = useSplatSettings({ engineRef, engineReady, sceneKind, backend })
  const { splatLoaded, splatDebug, splatRenderMode } = splat
  const splatRelight = useSplatRelight({ engineRef, engineReady, splatLoaded })
  const { raySettings, hybridLight, updateRayTracingSettings, updateHybridLight } =
    useRayTracingSettings({ rayCoordinatorRef, setError })

  const assets = useAssetActions({
    engineRef, geometryFactoryRef, rayCoordinatorRef,
    engineReady, backend, setBackend, enginePowerPreference,
    scene, splat, resetSplatRelight: splatRelight.resetSplatRelight, raySettings, hybridLight, setRenderMode, setError,
  })
  const { selectRayRenderMode, toggleRayPause, resetRayAccumulation } = useRayModeControls({
    rayCoordinatorRef, scene, raySettings, hybridLight, deferToWebGPU: assets.deferToWebGPU, assets, setError,
  })

  const showTileDensity = splatLoaded && splatRenderMode === 'tile' && splatDebug === 'tile-density'
  const stats = useStatsPolling({ engineRef, rayCoordinatorRef, engineReady, showStats, renderMode, showTileDensity })
  const { isFullscreen, toggleFullscreen } = useFullscreen()

  // Memoised on primitive inputs so the feature object (and everything keyed on it) is stable.
  const sceneFeatures = useMemo(
    () => getSceneFeatures({ sceneKind, backend, hasRayScene, hasHybridScene, splatRenderMode, renderMode }),
    [sceneKind, backend, hasRayScene, hasHybridScene, splatRenderMode, renderMode],
  )
  const postEffectIds = sceneFeatures.postEffects
  const showLightGizmo = lightGizmoVisible({ features: sceneFeatures, relightEnabled: splatRelight.relight.enabled, isVisualTest })
  // Stable, so the gizmo's per-frame loop is not restarted on every render.
  const getViewState = useCallback(() => engineRef.current?.scene?.getViewState?.() ?? null, [])
  const post = usePostEffects({ engineRef, engineReady, postEffectIds })

  // Stable wrappers: each call runs the latest handler, so these identities never change.
  // Shared by the command palette and the components below.
  const appCallbacks = useStableFunctions({
    openCommandPalette: () => setIsCommandPaletteOpen(true),
    closeCommandPalette: () => setIsCommandPaletteOpen(false),
    openShortcuts: () => setIsShortcutsOpen(true),
    closeShortcuts: () => setIsShortcutsOpen(false),
    changePowerPreference: (next) => setPowerPreference(savePowerPreference(next)),
    changeRelightLight: (light) => splatRelight.updateRelight({ light }),
    setUiMode,
    setBackend,
    setShowStats,
    loadCornellBox: assets.handleLoadCornellBox,
    loadGpuCornellBox: assets.handleLoadGpuCornellBox,
    loadSample: assets.handleLoadSample,
    loadSampleWithHybridShadows: assets.handleLoadSampleWithHybridShadows,
    loadAssetFolder: assets.handleLoadAssetFolder,
    openLocalFile: editor.handleOpenLocalFile,
    saveActiveFile: editor.handleSaveActiveFile,
    setSplatReduction: splat.setSplatReduction,
    setSplatRenderMode: splat.setSplatRenderMode,
    setShDegree: splat.setShDegree,
    setFlipSplatY: splat.setFlipSplatY,
    setSplatDebug: splat.setSplatDebug,
    toggleRelight: () => splatRelight.setRelightEnabled((on) => !on),
    setRelightLightType: splatRelight.setRelightLightType,
    resetRelightLights: splatRelight.resetRelightLights,
    toggleEffectsPanel: post.toggleEffectsPanel,
    clearEffects: post.clearAllEffects,
    resetScene: assets.handleResetScene,
  })

  // Rebuilt only when the feature set changes: the handlers above are stable.
  const commandPaletteActions = useMemo(
    () => filterPaletteActions(buildPaletteActions(appCallbacks), sceneFeatures),
    [appCallbacks, sceneFeatures],
  )

  const { shaderTree, engineTree, sceneTree } = useFileTrees(backend)

  const rayTracingControlsContent = sceneFeatures.renderModes.length > 1 && (
    <RayTracingControls
      backend={backend}
      availableModes={sceneFeatures.renderModes}
      renderMode={renderMode}
      hasRayScene={hasRayScene}
      hasHybridScene={hasHybridScene}
      capabilities={rayCoordinatorRef.current?.getCapabilities?.() || {}}
      paused={rayPaused}
      spp={stats?.spp || 0}
      sppCap={stats?.sppCap ?? raySettings.maxSamples}
      showSampleCap={sceneFeatures.sampleCap}
      raySettings={raySettings}
      hybridLight={hybridLight}
      onSelectMode={selectRayRenderMode}
      onTogglePause={toggleRayPause}
      onResetAccumulation={resetRayAccumulation}
      onChangeRaySettings={updateRayTracingSettings}
      onChangeHybridLight={updateHybridLight}
    />
  )

  return (
    <div className={`app-root ${uiMode === 'view' ? 'mode-view' : 'mode-edit'}`}>
      {/* View Mode Floating Bar & Legend */}
      {uiMode === 'view' && (
        <>
          <FloatingControlBar
            uiMode={uiMode}
            setUiMode={setUiMode}
            backend={backend}
            setBackend={setBackend}
            sceneFeatures={sceneFeatures}
            relight={splatRelight.relight}
            onChangeRelight={splatRelight.updateRelight}
            splatDebug={splatDebug}
            setSplatDebug={splat.setSplatDebug}
            showStats={showStats}
            setShowStats={setShowStats}
            renderMode={renderMode}
            setRenderMode={selectRayRenderMode}
            onOpenCommandPalette={appCallbacks.openCommandPalette}
            onResetScene={assets.handleResetScene}
            onToggleFullscreen={toggleFullscreen}
            isFullscreen={isFullscreen}
            logoJpg={logoJpg}
            stats={stats}
            paused={rayPaused}
            onTogglePause={toggleRayPause}
          />
          <MinimalLegend backend={backend} uiMode={uiMode} renderMode={renderMode} />
        </>
      )}

      {/* Edit Studio Mode Header */}
      {uiMode === 'edit' && (
        <TopMenuBar
          backend={backend}
          setBackend={setBackend}
          powerPreference={powerPreference}
          setPowerPreference={appCallbacks.changePowerPreference}
          uiMode={uiMode}
          setUiMode={setUiMode}
          textured={scene.textured}
          setTextured={scene.setTextured}
          currentShape={scene.currentShape}
          sceneFeatures={sceneFeatures}
          onSelectShape={scene.selectShape}
          splatLoaded={splatLoaded}
          relight={splatRelight.relight}
          onChangeRelight={splatRelight.updateRelight}
          splatDebug={splatDebug}
          setSplatDebug={splat.setSplatDebug}
          splatReduction={splat.splatReduction}
          setSplatReduction={splat.setSplatReduction}
          splatRenderMode={splatRenderMode}
          setSplatRenderMode={splat.setSplatRenderMode}
          shDegree={splat.shDegree}
          setShDegree={splat.setShDegree}
          flipSplatY={splat.flipSplatY}
          setFlipSplatY={splat.setFlipSplatY}
          showStats={showStats}
          setShowStats={setShowStats}
          showEffects={post.showEffects}
          onToggleEffects={post.toggleEffectsPanel}
          showExplorer={showExplorer}
          setShowExplorer={setShowExplorer}
          showEditorPanel={showEditorPanel}
          setShowEditorPanel={setShowEditorPanel}
          onLoadSampleModel={assets.handleLoadSample}
          onLoadSampleHybridShadows={assets.handleLoadSampleWithHybridShadows}
          onLoadAssetFolder={assets.handleLoadAssetFolder}
          onLoadCornellBox={assets.handleLoadCornellBox}
          onLoadGpuCornellBox={assets.handleLoadGpuCornellBox}
          onOpenLocalFile={editor.handleOpenLocalFile}
          onSaveActiveFile={editor.handleSaveActiveFile}
          onResetScene={assets.handleResetScene}
          onOpenCommandPalette={appCallbacks.openCommandPalette}
          onOpenShortcutsModal={appCallbacks.openShortcuts}
          logoJpg={logoJpg}
          renderMode={renderMode}
          RayTracingControlsContent={rayTracingControlsContent}
        />
      )}

      {/* Persistent Content Canvas Viewport (Never unmounted when toggling modes!) */}
      <div className="content">
        {uiMode === 'edit' && showExplorer && (
          <FileExplorer
            shaderTree={shaderTree}
            sceneTree={sceneTree}
            engineTree={engineTree}
            activePath={editor.activeTabPath}
            openFiles={editor.openFiles}
            onSelectFile={editor.selectFile}
            expandedFolders={editor.expandedFolders}
            onToggleFolder={editor.toggleFolder}
            onOpenLocalFile={editor.handleOpenLocalFile}
            onLoadAssetFolder={assets.handleLoadAssetFolder}
          />
        )}

        <div className="center-panel">
          <ViewportCanvases
            rasterCanvasRef={canvasRef}
            cpuCanvasRef={cpuCanvasRef}
            rasterKey={`${backend}:${enginePowerPreference ?? ''}`}
            renderMode={renderMode}
          >
            <StatsOverlay stats={stats} showStats={showStats} />
            {post.effectsPanelVisible && (
              <EffectsPanel
                catalog={post.effectCatalog}
                stack={post.engineEffectStack}
                onToggle={post.toggleEffect}
                onMove={post.moveEffectBy}
                onParam={post.setEffectParamValue}
                onClose={post.closeEffectsPanel}
              />
            )}
            {showTileDensity && <TileDensityLegend density={stats?.tileDensity} />}
            {showLightGizmo && (
              <LightGizmo
                light={splatRelight.relight.light}
                getViewState={getViewState}
                onChange={appCallbacks.changeRelightLight}
                edgeInset={uiMode === 'view' ? VIEW_MODE_GIZMO_INSET : undefined}
              />
            )}
          </ViewportCanvases>
        </div>

        {uiMode === 'edit' && showEditorPanel && (
          // Same container class as the real panel, so the layout holds while the chunk loads.
          <Suspense fallback={<aside className="right-panel flex-panel" aria-busy="true" />}>
            <CodeEditorPanel
              openFiles={editor.openFiles}
              activeTabPath={editor.activeTabPath}
              onSelectTab={editor.selectTab}
              onCloseTab={editor.closeTab}
              onFileContentChange={editor.handleFileContentChange}
              activeFileContent={editor.activeFileContent}
              activeFileMode={editor.activeFileMode}
              activeFileReadOnly={editor.activeFileReadOnly}
              autoRefresh={editor.autoRefresh}
              setAutoRefresh={editor.setAutoRefresh}
              onApply={editor.handleApply}
              onResetActive={editor.resetActiveFile}
              onSaveActiveFile={editor.handleSaveActiveFile}
              error={error}
            />
          </Suspense>
        )}
      </div>

      <CommandPalette
        isOpen={isCommandPaletteOpen}
        onClose={appCallbacks.closeCommandPalette}
        actions={commandPaletteActions}
      />
      <ShortcutsModal
        isOpen={isShortcutsOpen}
        onClose={appCallbacks.closeShortcuts}
      />
    </div>
  )
}
