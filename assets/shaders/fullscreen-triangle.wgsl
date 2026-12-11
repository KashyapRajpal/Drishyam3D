/**
 * @file Shared fullscreen-triangle vertex stage (no vertex buffers).
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * WGSL has no #include, so this is appended to blit.wgsl and every post-*.wgsl
 * through composeWgsl() (webgpu-helpers.js). None of those files defines its own
 * vs_main; a Jest test enforces that.
 */
@vertex
fn vs_main(@builtin(vertex_index) idx : u32) -> @builtin(position) vec4<f32> {
    // Oversized triangle covering the whole clip space.
    let pos = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -1.0),
        vec2<f32>( 3.0, -1.0),
        vec2<f32>(-1.0,  3.0),
    );
    return vec4<f32>(pos[idx], 0.0, 1.0);
}
