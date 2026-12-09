import { IsArray, IsEmail, IsOptional, IsString } from 'class-validator';

export class CreatePropietarioDto {
  @IsString()
  nombre: string;

  @IsOptional()
  @IsString()
  telefono?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  telefonos?: string[];

  @IsOptional()
  @IsEmail()
  email?: string;
}
