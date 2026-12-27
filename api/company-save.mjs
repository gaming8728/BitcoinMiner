import { handleSave } from './cloud-save.mjs';
export const config = {api:{bodyParser:{sizeLimit:"4mb"}}};
export default function company(req,res) {
  if (req.query.bundle !== '1') return res.status(400).json({error:'bundle'});
  return handleSave(req,res,true);
}
