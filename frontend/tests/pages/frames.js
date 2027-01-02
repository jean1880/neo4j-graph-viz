import { Deck, OrbitView } from '@deck.gl/core'
import { fitView, INITIAL_VIEW } from '/src/graph/camera.ts'
import { isNodesLayer } from '/src/graph/layers.ts'

const AXES = ['X', 'Y', 'Z']

let deck = null
let film = null

const setProps = Deck.prototype.setProps
/** Hands a picture on to deck.gl and keeps what it shows while a film is being made. */
Deck.prototype.setProps = function (props) {
  const layer = props.layers?.find(({ id }) => isNodesLayer(id))
  if (layer) {
    deck = this
    film?.frames.push(frameOf(props, layer, film.graph.data.value))
  }
  return setProps.call(this, props)
}

/** Returns the camera of a picture and where it has each node that it draws. */
function frameOf({ views, viewState }, { props }, { nodes, dimensions, shelf }) {
  const { getPosition, getRadius, getScale } = props.data.attributes
  const at = new Map()
  for (let i = 0; i < props.data.length; i++) {
    const size = getRadius ? getRadius.value[i] : getScale.value[i * 3]
    if (size > 0) at.set(nodes[i]?.id, [...getPosition.value.subarray(i * 3, i * 3 + 3)])
  }
  const whole = nodes.length === props.data.length && dimensions === (views instanceof OrbitView ? 3 : 2)
  return { at, whole, dimensions, shelf, view: viewState, camera: poseOf(viewState) }
}

/** Returns the numbers that make up a camera. */
function poseOf({ target, zoom, rotationX, rotationOrbit }) {
  return [...target, zoom, rotationX, rotationOrbit].join(' ')
}

/** Returns where the camera is now. */
export function camera() {
  return poseOf(deck.props.viewState)
}

/** Moves the camera as a hand on the mouse does, and keeps hold of it when told to. */
export function look(change, { hold = false } = {}) {
  const interactionState = { isDragging: hold, isPanning: true }
  deck.props.onInteractionStateChange(interactionState)
  deck.props.onViewStateChange({ viewState: { ...deck.props.viewState, ...change }, interactionState })
  if (!hold) letGo()
}

/** Lets go of the camera. */
export function letGo() {
  deck.props.onInteractionStateChange({ isDragging: false, isPanning: false })
}

/** Returns every picture that is drawn while something happens. */
export async function filmed(graph, happen) {
  film = { graph, frames: [] }
  try {
    await happen()
    return film.frames
  } finally {
    film = null
  }
}

/** Returns how far pictures have drawn nodes from given places at most, how many cameras there were with the one from before them, and whether each was of one piece. */
export function judge(frames, places, pose) {
  let strayed = 0
  for (const { at } of frames) {
    for (const [id, spot] of at) {
      const known = places.get(id)
      if (known) strayed = Math.max(strayed, Math.hypot(...known.map((value, axis) => value - spot[axis])))
    }
  }
  return {
    strayed,
    cameras: new Set([pose, ...frames.map(({ camera }) => camera)]).size,
    whole: frames.length > 0 && frames.every(({ whole }) => whole),
  }
}

/** Tells whether the camera of a picture is the one that fits what the picture draws, or other given places. */
export function fits({ at, view }, places = at) {
  const spots = [...places.values()]
  const bounds = {}
  AXES.forEach((name, axis) => {
    bounds[`min${name}`] = Math.min(...spots.map((spot) => spot[axis]))
    bounds[`max${name}`] = Math.max(...spots.map((spot) => spot[axis]))
  })
  const { target, zoom } = fitView(INITIAL_VIEW, bounds, innerWidth, innerHeight)
  return Math.abs(view.zoom - zoom) < 1e-3 && target.every((value, axis) => Math.abs(value - view.target[axis]) < 1e-3)
}
