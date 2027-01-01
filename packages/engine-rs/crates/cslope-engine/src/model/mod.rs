//! Port of `packages/engine/src/model`.

pub mod block_search;
pub mod build_slope;
pub mod canonical;
pub mod composite;
pub mod drawdown;
pub(crate) mod fos_passes;
pub mod geometry_ops;
pub mod input_limits;
pub mod mp_march;
pub mod optimize;
pub mod property_helpers;
pub mod reinforcement;
pub mod reliability;
pub mod result_warnings;
pub mod search;
pub mod sgi3d;
pub mod slice_index;
pub mod slices;
pub mod slope;
pub mod solvers;
pub mod steps;
pub mod surface;
pub mod surface_slide;
#[cfg(test)]
mod test_models;
pub mod waternet;
