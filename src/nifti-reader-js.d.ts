declare module 'nifti-reader-js' {
    interface NiftiHeader {
        datatypeCode: number;
        dims: number[];
        pixDims: number[];
        scl_slope: number;
        scl_inter: number;
        littleEndian: boolean;
        vox_offset: number;
        xyzt_units: number;
        cal_min: number;
        cal_max: number;
        qform_code: number;
        sform_code: number;
        /** 4x4, filas; ya resuelto por la libreria desde qform o sform (o diag(pixDims) si no hay ninguno). */
        affine: number[][];
    }

    function isCompressed(data: ArrayBuffer): boolean;
    function decompress(data: ArrayBuffer): ArrayBuffer;
    function isNIFTI(data: ArrayBuffer): boolean;
    function readHeader(data: ArrayBuffer): NiftiHeader;
    function readImage(header: NiftiHeader, data: ArrayBuffer): ArrayBuffer;
}
