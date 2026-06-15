import * as Location from 'expo-location';
import { DeviceMotion } from 'expo-sensors';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Dimensions,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';
import Svg, { Line, Polyline, Text as SvgText } from 'react-native-svg';

// ─── constants ────────────────────────────────────────────────────────────────
const { width: SW } = Dimensions.get('window');
const GRAPH_H = 260;
const MID = GRAPH_H / 2;
const G_PX = 70;    // pixels per 1 G on graph
const BOWL_R = 95;  // G-bowl radius px
const N = 120;      // ring-buffer length
const G = 9.81;
const RHO = 1.225;  // air density kg/m³
const LPF = 0.12;   // low-pass filter coefficient

// ─── types ────────────────────────────────────────────────────────────────────
type VParams = { mass: string; Cd: string; area: string; loss: string; Crr: string };

const DEFAULTS: VParams = { mass: '1500', Cd: '0.30', area: '2.2', loss: '15', Crr: '0.012' };

const PARAM_LABELS: [string, keyof VParams][] = [
  ['総重量 (kg)', 'mass'],
  ['Cd 値', 'Cd'],
  ['前面積 (m²)', 'area'],
  ['駆動ロス (%)', 'loss'],
  ['転がり Crr', 'Crr'],
];

// ─── physics ──────────────────────────────────────────────────────────────────
function calcPowerKW(vMs: number, longG: number, p: VParams): number {
  const m = parseFloat(p.mass) || 1500;
  const Cd = parseFloat(p.Cd) || 0.3;
  const A = parseFloat(p.area) || 2.2;
  const eta = 1 - (parseFloat(p.loss) || 15) / 100;
  const Crr = parseFloat(p.Crr) || 0.012;
  if (vMs < 0.3 || longG < -0.05) return 0;
  const fInertia = Math.max(0, m * longG * G);
  const fAero = 0.5 * RHO * Cd * A * vMs * vMs;
  const fRoll = Crr * m * G;
  return ((fInertia + fAero + fRoll) * vMs) / (eta * 1000);
}

// ─── graph helpers ────────────────────────────────────────────────────────────
function makePts(data: readonly number[], yOrig: number, scale: number): string {
  const step = SW / (N - 1);
  return data
    .map((v, i) => `${(i * step).toFixed(1)},${(yOrig - v * scale).toFixed(1)}`)
    .join(' ');
}

// ─── component ────────────────────────────────────────────────────────────────
export default function App() {
  const [active, setActive] = useState(false);
  const [showParams, setShowParams] = useState(false);
  const [params, setParams] = useState<VParams>(DEFAULTS);
  const [speedKmh, setSpeedKmh] = useState(0);
  const [speedMs, setSpeedMs] = useState(0);
  const [longG, setLongG] = useState(0);
  const [latG, setLatG] = useState(0);
  const [longHist, setLongHist] = useState<number[]>(() => Array(N).fill(0));
  const [latHist, setLatHist] = useState<number[]>(() => Array(N).fill(0));
  const [permError, setPermError] = useState<string | null>(null);

  // GPS state refs (safe to read from worklet via shared values)
  const prevV = useRef(0);
  const prevT = useRef(Date.now());

  // Shared values — accessible from both JS and UI-thread worklets
  const ballX = useSharedValue(0);
  const ballY = useSharedValue(0);
  const rollBase = useSharedValue(0);
  const gLongSV = useSharedValue(0); // GPS-derived longG, read by DeviceMotion worklet

  // ── derived ─────────────────────────────────────────────────────────────────
  const kw = useMemo(() => calcPowerKW(speedMs, longG, params), [speedMs, longG, params]);
  const ps = kw / 0.7355;
  const longPts = useMemo(() => makePts(longHist, MID, G_PX), [longHist]);
  const latPts = useMemo(() => makePts(latHist, MID, G_PX), [latHist]);

  // ── callbacks ───────────────────────────────────────────────────────────────
  // Called via runOnJS from DeviceMotion listener; stable ref (empty deps).
  const pushGraph = useCallback((lg: number, lat: number) => {
    setLongHist(prev => [...prev.slice(1), lg]);
    setLatHist(prev => [...prev.slice(1), lat]);
    setLongG(lg);
    setLatG(lat);
  }, []);

  // ── GPS subscription ─────────────────────────────────────────────────────────
  // Provides: speed (m/s → km/h) and longitudinal G via Δv/Δt.
  // Runs on JS thread; updates shared value gLongSV for DeviceMotion worklet.
  useEffect(() => {
    if (!active) return;
    const ref = { sub: null as Location.LocationSubscription | null };

    (async () => {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') {
        setActive(false);
        setPermError('位置情報のアクセス許可が必要です');
        return;
      }
      setPermError(null);

      ref.sub = await Location.watchPositionAsync(
        { accuracy: Location.Accuracy.BestForNavigation, timeInterval: 100, distanceInterval: 0 },
        loc => {
          const now = loc.timestamp;
          const v = Math.max(0, loc.coords.speed ?? 0);
          const dt = Math.max(0.05, (now - prevT.current) / 1000);
          const lg = Math.max(-3, Math.min(3, (v - prevV.current) / (dt * G)));
          prevV.current = v;
          prevT.current = now;
          gLongSV.value = lg;
          setSpeedMs(v);
          setSpeedKmh(v * 3.6);
        },
      );
    })();

    return () => { ref.sub?.remove(); };
  }, [active]);

  // ── DeviceMotion subscription (60 Hz) ────────────────────────────────────────
  // Lateral G from rotation.gamma; ball driven on UI thread via shared values.
  // runOnJS(pushGraph) bridges worklet → JS for React state updates.
  useEffect(() => {
    if (!active) return;
    DeviceMotion.setUpdateInterval(16);

    const sub = DeviceMotion.addListener(d => {
      if (!d.rotation) return;
      const lat = Math.sin(d.rotation.gamma - rollBase.value) * -1;
      const lg = gLongSV.value;

      const tx = Math.max(-BOWL_R, Math.min(BOWL_R, lat * BOWL_R * 1.5));
      const ty = Math.max(-BOWL_R, Math.min(BOWL_R, -lg * BOWL_R * 0.75));
      ballX.value = LPF * tx + (1 - LPF) * ballX.value;
      ballY.value = LPF * ty + (1 - LPF) * ballY.value;

      if (Math.random() < 0.25) runOnJS(pushGraph)(lg, lat);
    });

    return () => sub.remove();
  }, [active, pushGraph]);

  // ── calibrate ────────────────────────────────────────────────────────────────
  const calibrate = useCallback(() => {
    const s = DeviceMotion.addListener(d => {
      if (d.rotation) {
        rollBase.value = d.rotation.gamma;
        ballX.value = 0;
        ballY.value = 0;
        prevV.current = 0;
        prevT.current = Date.now();
        gLongSV.value = 0;
      }
      s.remove();
    });
  }, []);

  const handleStop = useCallback(() => {
    setActive(false);
    setSpeedKmh(0);
    setSpeedMs(0);
    setLongG(0);
    setLatG(0);
    setLongHist(Array(N).fill(0));
    setLatHist(Array(N).fill(0));
    ballX.value = 0;
    ballY.value = 0;
    gLongSV.value = 0;
    prevV.current = 0;
    prevT.current = Date.now();
  }, []);

  const ballStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: ballX.value }, { translateY: ballY.value }],
  }));

  // ── render ───────────────────────────────────────────────────────────────────
  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      {/* Header: speed / G values / power */}
      <View style={styles.header}>
        <View style={styles.col}>
          <Text style={styles.bigVal}>{speedKmh.toFixed(1)}</Text>
          <Text style={styles.unit}>km/h</Text>
        </View>
        <View style={[styles.col, { alignItems: 'center', gap: 4 }]}>
          <Text style={[styles.gLabel, { color: '#ffcc00' }]}>
            縦G {longG >= 0 ? '+' : ''}{longG.toFixed(2)}
          </Text>
          <Text style={[styles.gLabel, { color: '#00cc66' }]}>
            横G {latG >= 0 ? '+' : ''}{latG.toFixed(2)}
          </Text>
        </View>
        <View style={[styles.col, { alignItems: 'flex-end' }]}>
          <Text style={styles.bigVal}>{kw.toFixed(0)}</Text>
          <Text style={styles.unit}>kW / {ps.toFixed(0)} PS</Text>
        </View>
      </View>

      {permError != null && (
        <View style={styles.errorBar}>
          <Text style={styles.errorText}>{permError}</Text>
        </View>
      )}

      {/* Real-time SVG graph + G-bowl overlay */}
      <View style={styles.graphBox}>
        <Svg width={SW} height={GRAPH_H}>
          {/* Grid lines at ±0.5 G and ±1 G */}
          {([-1, -0.5, 0.5, 1] as const).map(v => (
            <Line
              key={v}
              x1={0} y1={MID - v * G_PX}
              x2={SW} y2={MID - v * G_PX}
              stroke="#252525" strokeWidth={1} strokeDasharray="3,5"
            />
          ))}
          <Line x1={0} y1={MID} x2={SW} y2={MID} stroke="#3a3a3a" strokeWidth={1} />

          <Polyline points={longPts} fill="none" stroke="#ffcc00" strokeWidth={2} />
          <Polyline points={latPts} fill="none" stroke="#00cc66" strokeWidth={2} />

          {/* Legend + G labels */}
          <SvgText x={SW - 6} y={14} fill="#ffcc00" fontSize={9} textAnchor="end">縦G</SvgText>
          <SvgText x={SW - 6} y={27} fill="#00cc66" fontSize={9} textAnchor="end">横G</SvgText>
          <SvgText x={4} y={MID - G_PX - 3} fill="#444" fontSize={8}>+1G</SvgText>
          <SvgText x={4} y={MID + G_PX + 9} fill="#444" fontSize={8}>-1G</SvgText>
        </Svg>

        {active && (
          <View style={styles.bowlWrap}>
            <View style={styles.bowlOuter}>
              <View style={styles.bowlInner} />
              <View style={styles.crossH} />
              <View style={styles.crossV} />
              <Animated.View style={[styles.ball, ballStyle]} />
            </View>
          </View>
        )}
      </View>

      {/* Vehicle params (collapsible) */}
      <TouchableOpacity
        style={styles.paramHeader}
        onPress={() => setShowParams(v => !v)}
        activeOpacity={0.7}
      >
        <Text style={styles.paramHeaderText}>{showParams ? '▲' : '▼'}  車両パラメータ</Text>
      </TouchableOpacity>

      {showParams && (
        <View style={styles.paramPanel}>
          {PARAM_LABELS.map(([label, key]) => (
            <View key={key} style={styles.paramRow}>
              <Text style={styles.paramLabel}>{label}</Text>
              <TextInput
                style={styles.paramInput}
                keyboardType="decimal-pad"
                value={params[key]}
                onChangeText={v => setParams(p => ({ ...p, [key]: v }))}
                selectTextOnFocus
                returnKeyType="done"
              />
            </View>
          ))}
        </View>
      )}

      {/* Controls */}
      <View style={styles.controls}>
        <TouchableOpacity
          style={[styles.btn, !active && styles.btnMuted]}
          onPress={calibrate}
          disabled={!active}
        >
          <Text style={styles.btnText}>基準設定</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.btn, active ? styles.btnStop : styles.btnStart]}
          onPress={active ? handleStop : () => setActive(true)}
        >
          <Text style={styles.btnText}>{active ? '■ 停止' : '▶ 開始'}</Text>
        </TouchableOpacity>
      </View>
    </KeyboardAvoidingView>
  );
}

// ─── styles ───────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#111',
    paddingTop: Platform.select({ ios: 50, android: 28, default: 20 }),
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#2a2a2a',
  },
  col: { alignItems: 'flex-start', minWidth: 80 },
  bigVal: {
    color: '#fff',
    fontSize: 38,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    lineHeight: 44,
  },
  unit: { color: '#666', fontSize: 11 },
  gLabel: { fontSize: 14, fontWeight: '600', fontVariant: ['tabular-nums'] },
  errorBar: { backgroundColor: '#cc2200', paddingVertical: 6, paddingHorizontal: 16 },
  errorText: { color: '#fff', fontSize: 12 },
  graphBox: {
    width: SW,
    height: GRAPH_H,
    position: 'relative',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#2a2a2a',
  },
  bowlWrap: {
    ...StyleSheet.absoluteFill,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(17,17,17,0.2)',
  },
  bowlOuter: {
    width: BOWL_R * 2,
    height: BOWL_R * 2,
    borderRadius: BOWL_R,
    borderWidth: 1.5,
    borderColor: 'rgba(0,140,255,0.45)',
    backgroundColor: 'rgba(0,80,200,0.05)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  bowlInner: {
    position: 'absolute',
    width: BOWL_R,
    height: BOWL_R,
    borderRadius: BOWL_R / 2,
    borderWidth: 1,
    borderColor: 'rgba(0,140,255,0.2)',
  },
  crossH: {
    position: 'absolute',
    width: BOWL_R * 2 - 6,
    height: StyleSheet.hairlineWidth,
    backgroundColor: 'rgba(0,140,255,0.2)',
  },
  crossV: {
    position: 'absolute',
    width: StyleSheet.hairlineWidth,
    height: BOWL_R * 2 - 6,
    backgroundColor: 'rgba(0,140,255,0.2)',
  },
  ball: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#00ff66',
    shadowColor: '#00ff66',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.9,
    shadowRadius: 8,
    elevation: 6,
  },
  paramHeader: {
    backgroundColor: '#1a1a1a',
    paddingVertical: 8,
    paddingHorizontal: 20,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#2a2a2a',
  },
  paramHeaderText: { color: '#777', fontSize: 13 },
  paramPanel: {
    backgroundColor: '#161616',
    paddingHorizontal: 20,
    paddingVertical: 10,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#2a2a2a',
  },
  paramRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  paramLabel: { color: '#999', fontSize: 13, flex: 1 },
  paramInput: {
    color: '#fff',
    backgroundColor: '#262626',
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    fontSize: 14,
    width: 88,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  controls: {
    flexDirection: 'row',
    gap: 16,
    paddingHorizontal: 20,
    paddingVertical: 14,
    paddingBottom: Platform.select({ ios: 32, default: 14 }),
    marginTop: 'auto',
  },
  btn: {
    flex: 1,
    paddingVertical: 14,
    borderRadius: 28,
    alignItems: 'center',
    backgroundColor: '#2a2a2a',
  },
  btnStart: { backgroundColor: '#0055ee' },
  btnStop: { backgroundColor: '#cc2200' },
  btnMuted: { backgroundColor: '#1e1e1e' },
  btnText: { color: '#fff', fontSize: 15, fontWeight: '700' },
});
